import {
    validateReview,
    checkpoint,
    type ReviewRange,
    type ReviewedPage,
} from './reviewStore';
import { filesOf } from './parse';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { TABLES } from '../../core/db/schema';
import type {
    ArchiveTarget,
    ChannelProgress,
    ChannelStatus,
    FileKind,
    FileRef,
    MemberSnapshot,
    RawMessage,
} from './types';

/** Upper bounds on rows one query returns. */
const CHANNEL_BATCH = 2_000;
const MAX_CHANNELS = 50 * CHANNEL_BATCH;

function batches<T>(values: readonly T[]) {
    if (values.length > MAX_CHANNELS)
        throw new Error('Archive target limit exceeded');
    const pages: T[][] = [];
    for (let start = 0; start < values.length; start += CHANNEL_BATCH)
        pages.push(values.slice(start, start + CHANNEL_BATCH));
    return pages;
}
const MAX_ROWS = 500;
/** Failures before a channel walk stops for good, until restarted. */
export const MAX_CHANNEL_FAILURES = 5;
/** Failures before a file is given up on. */
export const MAX_FILE_FAILURES = 5;
/** A file that failed, or was held for space, is tried again after this. */
export const FILE_RETRY_MS = 10 * 60_000;

type Row = Record<string, unknown>;

const C = TABLES.archiveChannels;
const M = TABLES.archiveMessages;
const MB = TABLES.archiveMembers;
const F = TABLES.archiveFiles;

const STATUSES: readonly ChannelStatus[] = [
    'walking',
    'current',
    'failed',
    'forbidden',
];

function parseProgress(row: Row): ChannelProgress {
    const status = STATUSES.find((s) => s === row.status);
    if (!status) throw new Error(`archive channel has status ${row.status}`);
    return {
        channelId: String(row.channelId),
        guildId: String(row.guildId),
        kind: row.kind === 'thread' ? 'thread' : 'channel',
        parentId: row.parentId == null ? null : String(row.parentId),
        afterId: String(row.afterId),
        status,
        messages: Number(row.messages),
        failures: Number(row.failures),
        walkedAt: row.walkedAt instanceof Date ? row.walkedAt : null,
    };
}

/** A message row: the API JSON, or nothing for an opted-out author. */
export interface MessageRow {
    readonly message: RawMessage;
    readonly redacted: boolean;
}

/** A file to download again, with where its message lives. */
export interface FileRetry {
    readonly kind: FileKind;
    readonly sourceId: string;
    readonly messageId: string;
    readonly channelId: string;
}

export interface ArchiveTotals {
    readonly channels: number;
    readonly current: number;
    readonly messages: number;
    readonly stored: number;
    readonly pending: number;
    readonly bytes: number;
}

/** The archive's tables (migration 00015). */
export class PostgresArchiveStore {
    constructor(private readonly db: Sequelize) {}

    /** Adds channels the archive has not seen yet, to walk from the start. */
    async ensureChannels(
        targets: readonly ArchiveTarget[],
        now: Date
    ): Promise<void> {
        for (const page of batches(targets)) {
            await this.db.query(
                `INSERT INTO ${C} AS c ("channelId","guildId",kind,"parentId","afterId",status,"updatedAt")
                 SELECT "channelId","guildId",kind,"parentId",'0','walking',$2
                 FROM jsonb_to_recordset($1::jsonb) AS t("channelId" text,"guildId" text,kind text,"parentId" text)
                 WHERE NOT EXISTS(SELECT 1 FROM ${C} known WHERE known."channelId"=t."channelId"
                    AND known."parentId" IS NOT DISTINCT FROM t."parentId")
                 ON CONFLICT ("channelId") DO UPDATE SET "parentId"=EXCLUDED."parentId"
                 WHERE c."guildId"=EXCLUDED."guildId" AND c."parentId" IS DISTINCT FROM EXCLUDED."parentId"`,
                { bind: [JSON.stringify(page), now] }
            );
        }
    }

    async channels(
        guildId: string,
        ids: readonly string[]
    ): Promise<ChannelProgress[]> {
        const progress: ChannelProgress[] = [];
        for (const page of batches(ids)) {
            const rows = await this.db.query<Row>(
                `SELECT "channelId","guildId",kind,"parentId","afterId",status,messages,failures,"walkedAt"
                 FROM ${C} WHERE "guildId"=$1 AND "channelId"=ANY($2)
                 ORDER BY "updatedAt","channelId" LIMIT $3`,
                {
                    bind: [guildId, page, CHANNEL_BATCH],
                    type: QueryTypes.SELECT,
                }
            );
            progress.push(...rows.map(parseProgress));
        }
        return progress;
    }

    /** Records a page: the walk goes on after `afterId`. */
    async advance(
        channelId: string,
        afterId: string,
        added: number,
        now: Date
    ): Promise<void> {
        await this.db.query(
            `UPDATE ${C} SET "afterId" = $2, messages = messages + $3, failures = 0, "lastError" = NULL,
                    status = CASE WHEN status = 'current' THEN 'current' ELSE 'walking' END, "updatedAt" = $4
             WHERE "channelId" = $1`,
            { bind: [channelId, afterId, added, now] }
        );
    }

    /** The walk reached the newest message. */
    async caughtUp(channelId: string, now: Date): Promise<void> {
        await this.db.query(
            `UPDATE ${C} SET status = 'current', failures = 0, "lastError" = NULL, "walkedAt" = $2, "updatedAt" = $2
             WHERE "channelId" = $1`,
            { bind: [channelId, now] }
        );
    }

    async setStatus(
        channelId: string,
        status: 'forbidden' | 'walking',
        now: Date
    ): Promise<void> {
        await this.db.query(
            `UPDATE ${C} SET status = $2, failures = 0, "updatedAt" = $3 WHERE "channelId" = $1`,
            { bind: [channelId, status, now] }
        );
    }

    /** Counts a failed walk; at MAX_CHANNEL_FAILURES it stops. */
    async failed(channelId: string, error: string, now: Date): Promise<void> {
        await this.db.query(
            `UPDATE ${C} SET failures = failures + 1, "lastError" = $2, "updatedAt" = $3,
                    status = CASE WHEN failures + 1 >= $4 THEN 'failed' ELSE status END
             WHERE "channelId" = $1`,
            {
                bind: [
                    channelId,
                    error.slice(0, 500),
                    now,
                    MAX_CHANNEL_FAILURES,
                ],
            }
        );
    }

    /** Commit a whole page and its references before advancing the cursor. */
    async saveMessages(
        guildId: string,
        rows: readonly MessageRow[],
        now: Date
    ) {
        if (!rows.length || rows.length > 100)
            throw new Error('Invalid archive page size');
        return this.db.transaction((transaction) =>
            this.writePage(guildId, rows, now, transaction)
        );
    }

    private async writePage(
        guildId: string,
        rows: readonly MessageRow[],
        now: Date,
        transaction: Transaction
    ) {
        const accepted = await this.upsertPage(guildId, rows, now, transaction);
        if (accepted.length !== rows.length) {
            const changed = new Set(accepted.map((row) => row.messageId));
            const skipped = rows.filter((row) => !changed.has(row.message.id));
            accepted.push(
                ...(await this.unchanged(guildId, skipped, transaction))
            );
        }
        const visible = new Set(
            accepted.filter((r) => !r.redacted).map((r) => r.messageId)
        );
        const kept = rows
            .map((r) => r.message)
            .filter((m) => visible.has(m.id));
        const hashes = await this.reconcile(
            accepted.map((r) => r.messageId),
            kept,
            now,
            transaction
        );
        return { kept, hashes };
    }

    async commitReview(r: ReviewRange, page: ReviewedPage, now: Date) {
        validateReview(r, page);
        return this.db.transaction(async (transaction) => {
            await checkpoint(this.db, transaction, r, page.next, now);
            await this.guardBlankContent(page.messages, transaction);
            const rows = page.messages.map((message) => ({
                message,
                redacted: false,
            }));
            const saved = rows.length
                ? await this.writePage(r.guildId, rows, now, transaction)
                : { hashes: [] };
            if (!page.removed.length)
                return { hashes: saved.hashes, deleted: 0 };
            const removed = await this.db.query<{ messageId: string }>(
                `DELETE FROM ${M} WHERE "guildId"=$1 AND "channelId"=$2 AND "messageId"=ANY($3)
                   AND NOT redacted RETURNING "messageId"`,
                {
                    bind: [r.guildId, r.channelId, page.removed],
                    transaction,
                    type: QueryTypes.SELECT,
                }
            );
            const hashes = await this.dropFiles(
                removed.map((row) => row.messageId),
                transaction
            );
            return {
                hashes: [...saved.hashes, ...hashes],
                deleted: removed.length,
            };
        });
    }

    // A response with hidden message content can look like a bulk edit.
    // Preserve existing data if content disappeared without a new revision.
    private async guardBlankContent(
        messages: RawMessage[],
        transaction: Transaction
    ) {
        const blank = messages
            .filter((m) => !m.json.content && !m.attachments.length)
            .map((m) => ({ id: m.id, edited: m.edited_timestamp }));
        if (!blank.length) return;
        const suspect = await this.db.query(
            `SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS p(id text,edited timestamptz)
             JOIN ${M} m ON m."messageId"=p.id AND m."editedAt" IS NOT DISTINCT FROM p.edited
             WHERE NOT m.redacted AND (COALESCE(m.raw->>'content','')<>'' OR m.raw->'attachments'<>'[]'::jsonb)
             LIMIT 1 FOR UPDATE OF m`,
            {
                bind: [JSON.stringify(blank)],
                type: QueryTypes.SELECT,
                transaction,
            }
        );
        if (suspect.length) throw new Error('Unconfirmed archive content loss');
    }

    // Identical messages still need reference repair. Ignore older edits and
    // redactions, and fail the page on a channel, guild or author collision.
    private async unchanged(
        guildId: string,
        rows: readonly MessageRow[],
        transaction: Transaction
    ) {
        const keys = rows.map(({ message: m }) => ({
            id: m.id,
            channel: m.channel_id,
            author: m.author.id,
            edited: m.edited_timestamp,
        }));
        const matches = await this.db.query<{
            messageId: string;
            redacted: boolean;
            current: boolean;
        }>(
            `SELECT m."messageId",m.redacted,m."editedAt" IS NOT DISTINCT FROM p.edited AS current
             FROM jsonb_to_recordset($1::jsonb) AS p(id text,channel text,author text,edited timestamptz)
             JOIN ${M} m ON m."messageId"=p.id AND m."channelId"=p.channel AND m."authorId"=p.author AND m."guildId"=$2`,
            {
                bind: [JSON.stringify(keys), guildId],
                type: QueryTypes.SELECT,
                transaction,
            }
        );
        if (matches.length !== rows.length)
            throw new Error('Conflicting archive message owner');
        return matches.filter((m) => !m.redacted && m.current);
    }

    private upsertPage(
        guildId: string,
        rows: readonly MessageRow[],
        now: Date,
        transaction: Transaction
    ) {
        const page = rows.map(({ message: m, redacted }) => ({
            id: m.id,
            channel: m.channel_id,
            author: m.author.id,
            created: m.timestamp,
            edited: m.edited_timestamp,
            raw: redacted ? null : m.json,
            redacted,
        }));
        return this.db.query<{ messageId: string; redacted: boolean }>(
            `WITH incoming AS (
              SELECT p.*, p.redacted OR o."discordUserId" IS NOT NULL AS hidden
              FROM jsonb_to_recordset($1::jsonb) AS p(id text,channel text,author text,created timestamptz,edited timestamptz,raw jsonb,redacted boolean)
              LEFT JOIN ${TABLES.historyOptOuts} o ON o."discordUserId"=p.author
            )
            INSERT INTO ${M} AS old ("messageId","channelId","guildId","authorId","createdAt","editedAt",raw,redacted,"fetchedAt")
            SELECT id,channel,$2,author,created,edited,CASE WHEN hidden THEN NULL ELSE raw END,hidden,$3 FROM incoming ORDER BY id
            ON CONFLICT ("messageId") DO UPDATE SET "editedAt"=EXCLUDED."editedAt",raw=EXCLUDED.raw,
                redacted=EXCLUDED.redacted,"fetchedAt"=EXCLUDED."fetchedAt"
            WHERE old."channelId"=EXCLUDED."channelId" AND old."guildId"=EXCLUDED."guildId" AND old."authorId"=EXCLUDED."authorId"
              AND (old.raw IS DISTINCT FROM EXCLUDED.raw OR old.redacted IS DISTINCT FROM EXCLUDED.redacted)
              AND NOT old.redacted AND (old."editedAt" IS NULL OR EXCLUDED.redacted OR old."editedAt" <= EXCLUDED."editedAt")
            RETURNING "messageId",redacted`,
            {
                bind: [JSON.stringify(page), guildId, now],
                type: QueryTypes.SELECT,
                transaction,
            }
        );
    }

    private async reconcile(
        ids: string[],
        kept: RawMessage[],
        now: Date,
        transaction: Transaction
    ) {
        const refs = kept.flatMap(filesOf);
        await this.saveFiles(refs, now, transaction);
        const keep = refs
            .filter((f) => f.kind === 'attachment')
            .map((f) => f.sourceId);
        return this.dropFiles(ids, transaction, keep);
    }

    /** A gateway edit may finish after deletion, redaction, or a newer edit. */
    async updateMessage(
        guildId: string,
        row: MessageRow,
        now: Date
    ): Promise<string[]> {
        return this.db.transaction(async (transaction) => {
            const accepted = await this.applyEdit(
                guildId,
                row,
                now,
                transaction
            );
            if (!accepted) return [];
            return this.reconcile(
                [row.message.id],
                accepted.redacted ? [] : [row.message],
                now,
                transaction
            );
        });
    }

    private async applyEdit(
        guildId: string,
        row: MessageRow,
        now: Date,
        transaction: Transaction
    ) {
        const { message: m, redacted } = row;
        const [accepted] = await this.db.query<{ redacted: boolean }>(
            `UPDATE ${M} SET "editedAt"=$5, "fetchedAt"=$6,
                raw=CASE WHEN $7 OR EXISTS(SELECT 1 FROM ${TABLES.historyOptOuts} WHERE "discordUserId"=$4)
                    THEN NULL ELSE $8::jsonb END,
                redacted=$7 OR EXISTS(SELECT 1 FROM ${TABLES.historyOptOuts} WHERE "discordUserId"=$4)
             WHERE "messageId"=$1 AND "channelId"=$2 AND "guildId"=$3 AND "authorId"=$4
               AND NOT redacted AND ("editedAt" IS NULL OR "editedAt" <= $5) RETURNING redacted`,
            {
                transaction,
                type: QueryTypes.SELECT,
                bind: [
                    m.id,
                    m.channel_id,
                    guildId,
                    m.author.id,
                    m.edited_timestamp ? new Date(m.edited_timestamp) : null,
                    now,
                    redacted,
                    redacted ? null : JSON.stringify(m.json),
                ],
            }
        );
        return accepted;
    }

    async hasMessage(messageId: string): Promise<boolean> {
        const rows = await this.db.query<Row>(
            `SELECT 1 FROM ${M} WHERE "messageId" = $1 AND NOT redacted`,
            { bind: [messageId], type: QueryTypes.SELECT }
        );
        return rows.length > 0;
    }

    /** Which of these users opted out of history (identity's opt-out). */
    async optedOut(userIds: readonly string[]): Promise<Set<string>> {
        if (userIds.length === 0) return new Set();
        const rows = await this.db.query<Row>(
            `SELECT "discordUserId" FROM ${TABLES.historyOptOuts} WHERE "discordUserId" = ANY($1)`,
            { bind: [userIds.slice(0, MAX_ROWS)], type: QueryTypes.SELECT }
        );
        return new Set(rows.map((r) => String(r.discordUserId)));
    }

    /** Parent rows stay locked until both message and file changes commit. */
    private async saveFiles(
        refs: readonly FileRef[],
        now: Date,
        transaction: Transaction
    ) {
        if (refs.length > 1300)
            throw new Error('Archive file page exceeds limit');
        if (!refs.length) return;
        const rows = refs.map(
            ({ kind, sourceId, messageId, filename, size, contentType }) => ({
                kind,
                sourceId,
                messageId,
                filename,
                size,
                contentType,
            })
        );
        const payload = JSON.stringify(rows);
        await this.db.query(
            `INSERT INTO ${F} (kind,"sourceId","messageId",filename,size,"contentType",status,"updatedAt")
             SELECT kind,"sourceId","messageId",filename,size,"contentType",'pending',$2
             FROM jsonb_to_recordset($1::jsonb) AS r(kind text,"sourceId" text,"messageId" text,filename text,size bigint,"contentType" text)
             ORDER BY kind,"sourceId","messageId"
             ON CONFLICT (kind,"sourceId") DO NOTHING`,
            { bind: [payload, now], transaction }
        );
        const conflicts = await this.db.query(
            `SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS r(kind text,"sourceId" text,"messageId" text)
             JOIN ${F} f USING(kind,"sourceId")
             WHERE r.kind='attachment' AND f."messageId"<>r."messageId" LIMIT 1`,
            {
                bind: [payload],
                transaction,
                type: QueryTypes.SELECT,
            }
        );
        if (conflicts.length)
            throw new Error('Conflicting archive attachment owner');
        await this.recoverFiles(payload, now, transaction);
    }

    // A repeated reference can restore a lost retry source for a shared sticker.
    // Give previously unavailable references a fresh URL within the same budget.
    private async recoverFiles(
        payload: string,
        now: Date,
        transaction: Transaction
    ) {
        await this.db.query(
            `UPDATE ${F} f SET "messageId"=r."messageId",
                status=CASE WHEN f.status='gone' THEN 'pending' ELSE f.status END,
                "updatedAt"=$2
             FROM (SELECT DISTINCT ON (kind,"sourceId") kind,"sourceId","messageId"
                   FROM jsonb_to_recordset($1::jsonb) AS p(kind text,"sourceId" text,"messageId" text)
                   ORDER BY kind,"sourceId","messageId") r
             WHERE f.kind=r.kind AND f."sourceId"=r."sourceId" AND f.failures<$3
             AND (f.status='gone' OR (f.kind='sticker' AND f.status IN ('pending','failed')
                AND NOT EXISTS(SELECT 1 FROM ${M} m WHERE m."messageId"=f."messageId" AND NOT m.redacted
                    AND m.raw->'sticker_items' @> jsonb_build_array(jsonb_build_object('id',f."sourceId")))))`,
            { bind: [payload, now, MAX_FILE_FAILURES], transaction }
        );
    }

    /** True when the file still has to be downloaded. */
    async fileWanted(kind: FileKind, sourceId: string): Promise<boolean> {
        const rows = await this.db.query<Row>(
            `SELECT 1 FROM ${F} WHERE kind = $1 AND "sourceId" = $2 AND status IN ('pending', 'failed') AND failures < $3`,
            {
                bind: [kind, sourceId, MAX_FILE_FAILURES],
                type: QueryTypes.SELECT,
            }
        );
        return rows.length > 0;
    }

    async fileStored(
        kind: FileKind,
        sourceId: string,
        stored: { sha256: string; size: number },
        now: Date
    ): Promise<boolean> {
        const rows = await this.db.query(
            `UPDATE ${F} SET status = 'stored', sha256 = $3, size = $4, "updatedAt" = $5 WHERE kind = $1 AND "sourceId" = $2 AND status IN ('pending','failed') RETURNING 1`,
            {
                bind: [kind, sourceId, stored.sha256, stored.size, now],
                type: QueryTypes.SELECT,
            }
        );
        return rows.length === 1;
    }

    async referenced(hash: string) {
        const rows = await this.db.query(
            `SELECT 1 FROM ${F} WHERE sha256=$1 LIMIT 1`,
            { bind: [hash], type: QueryTypes.SELECT }
        );
        return rows.length > 0;
    }

    async fileGone(kind: FileKind, sourceId: string, now: Date) {
        await this.db.query(
            `UPDATE ${F} SET status = 'gone', failures=failures+1, "updatedAt" = $3 WHERE kind = $1 AND "sourceId" = $2 AND status IN ('pending','failed')`,
            { bind: [kind, sourceId, now] }
        );
    }

    /** Held for space: tried again FILE_RETRY_MS from now. */
    async fileHeld(kind: FileKind, sourceId: string, now: Date) {
        await this.db.query(
            `UPDATE ${F} SET "updatedAt" = $3 WHERE kind = $1 AND "sourceId" = $2 AND status IN ('pending','failed')`,
            { bind: [kind, sourceId, now] }
        );
    }

    async fileFailed(kind: FileKind, sourceId: string, now: Date) {
        await this.db.query(
            `UPDATE ${F} SET status = 'failed', failures = failures + 1, "updatedAt" = $3 WHERE kind = $1 AND "sourceId" = $2 AND status IN ('pending','failed')`,
            { bind: [kind, sourceId, now] }
        );
    }

    /**
     * Files still to fetch whose last attempt is over FILE_RETRY_MS old,
     * oldest attempt first, with their channel.
     */
    async filesToRetry(
        limit: number,
        now: Date,
        channels: readonly string[]
    ): Promise<FileRetry[]> {
        if (!channels.length) return [];
        const before = new Date(now.getTime() - FILE_RETRY_MS);
        const rows = await this.db.query<Row>(
            `SELECT f.kind, f."sourceId", f."messageId", m."channelId" FROM ${F} f
             JOIN ${M} m ON m."messageId" = f."messageId" AND NOT m.redacted
             WHERE NOT EXISTS (SELECT 1 FROM ${TABLES.historyOptOuts} o WHERE o."discordUserId"=m."authorId")
             AND m."channelId"=ANY($4) AND f.status IN ('pending', 'failed') AND f.failures < $1 AND f."updatedAt" < $3
             ORDER BY f."updatedAt" LIMIT $2`,
            {
                bind: [
                    MAX_FILE_FAILURES,
                    Math.min(limit, MAX_ROWS),
                    before,
                    channels,
                ],
                type: QueryTypes.SELECT,
            }
        );
        return rows.map((r) => ({
            kind: r.kind === 'sticker' ? 'sticker' : 'attachment',
            sourceId: String(r.sourceId),
            messageId: String(r.messageId),
            channelId: String(r.channelId),
        }));
    }

    /** When each user's snapshot was last taken in this guild. */
    async membersSeen(
        guildId: string,
        userIds: readonly string[]
    ): Promise<Map<string, Date>> {
        if (userIds.length === 0) return new Map();
        const rows = await this.db.query<Row>(
            `SELECT "userId", "seenAt" FROM ${MB} WHERE "guildId" = $1 AND "userId" = ANY($2)`,
            {
                bind: [guildId, userIds.slice(0, MAX_ROWS)],
                type: QueryTypes.SELECT,
            }
        );
        return new Map(
            rows.map((r) => [String(r.userId), new Date(String(r.seenAt))])
        );
    }

    async saveMember(member: MemberSnapshot, now: Date): Promise<void> {
        const m = member;
        await this.db.query(
            `INSERT INTO ${MB} ("guildId", "userId", username, "globalName", nick, avatar, "serverAvatar", "inGuild", "seenAt")
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT ("guildId", "userId") DO UPDATE SET username = EXCLUDED.username, "globalName" = EXCLUDED."globalName",
                nick = EXCLUDED.nick, avatar = EXCLUDED.avatar, "serverAvatar" = EXCLUDED."serverAvatar",
                "inGuild" = EXCLUDED."inGuild", "seenAt" = EXCLUDED."seenAt"`,
            {
                bind: [
                    m.guildId,
                    m.userId,
                    m.username,
                    m.globalName,
                    m.nick,
                    m.avatar,
                    m.serverAvatar,
                    m.inGuild,
                    now,
                ],
            }
        );
    }

    /**
     * Empties the messages of authors who opted out, and drops their file
     * rows. Returns the hashes no other row refers to, to delete from disk.
     */
    async redactOptedOut(limit: number): Promise<string[]> {
        return this.db.transaction(async (transaction) => {
            const ids = await this.db.query<Row>(
                `UPDATE ${M} SET raw = NULL, redacted = true WHERE "messageId" IN (
                SELECT m."messageId" FROM ${M} m JOIN ${TABLES.historyOptOuts} o ON o."discordUserId" = m."authorId"
                WHERE NOT m.redacted OR EXISTS (
                    SELECT 1 FROM ${F} f WHERE f."messageId" = m."messageId" AND f.kind = 'attachment'
                ) LIMIT $1) RETURNING "messageId"`,
                {
                    bind: [Math.min(limit, MAX_ROWS)],
                    type: QueryTypes.SELECT,
                    transaction,
                }
            );
            return this.dropFiles(
                ids.map((r) => String(r.messageId)),
                transaction
            );
        });
    }

    /**
     * Deletes a message Discord deleted, and its file rows. Returns the
     * hashes no other row refers to, to delete from disk.
     */
    async deleteMessage(messageId: string): Promise<string[]> {
        return this.db.transaction(async (transaction) => {
            await this.db.query(`DELETE FROM ${M} WHERE "messageId"=$1`, {
                bind: [messageId],
                transaction,
            });
            return this.dropFiles([messageId], transaction);
        });
    }

    /**
     * Drops the attachment rows of these messages. Sticker images are the
     * server's, shared by many messages, so they stay.
     */
    private async dropFiles(
        messageIds: readonly string[],
        transaction: Transaction,
        keep: readonly string[] = []
    ): Promise<string[]> {
        if (messageIds.length === 0) return [];
        const dropped = await this.db.query<Row>(
            `DELETE FROM ${F} WHERE "messageId" = ANY($1) AND kind = 'attachment' AND NOT ("sourceId"=ANY($2)) RETURNING sha256`,
            { bind: [messageIds, keep], type: QueryTypes.SELECT, transaction }
        );
        const hashes = [
            ...new Set(
                dropped
                    .filter((r) => r.sha256 != null)
                    .map((r) => String(r.sha256))
            ),
        ];
        if (hashes.length === 0) return [];
        const kept = await this.db.query<Row>(
            `SELECT DISTINCT sha256 FROM ${F} WHERE sha256 = ANY($1)`,
            { bind: [hashes], type: QueryTypes.SELECT, transaction }
        );
        const still = new Set(kept.map((r) => String(r.sha256)));
        return hashes.filter((h) => !still.has(h));
    }

    async totals(): Promise<ArchiveTotals> {
        const [row] = await this.db.query<Row>(
            `SELECT (SELECT count(*) FROM ${C}) AS channels,
                    (SELECT count(*) FROM ${C} WHERE status = 'current') AS current,
                    (SELECT count(*) FROM ${M}) AS messages,
                    (SELECT count(*) FROM ${F} WHERE status = 'stored') AS stored,
                    (SELECT count(*) FROM ${F} WHERE status IN ('pending', 'failed')) AS pending,
                    (SELECT coalesce(sum(size), 0) FROM ${F} WHERE status = 'stored') AS bytes`,
            { type: QueryTypes.SELECT }
        );
        return {
            channels: Number(row?.channels ?? 0),
            current: Number(row?.current ?? 0),
            messages: Number(row?.messages ?? 0),
            stored: Number(row?.stored ?? 0),
            pending: Number(row?.pending ?? 0),
            bytes: Number(row?.bytes ?? 0),
        };
    }
}

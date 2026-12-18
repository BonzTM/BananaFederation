import {
    ConnectionError,
    TimeoutError,
    QueryTypes,
    type Sequelize,
    type Transaction,
} from 'sequelize';
import { TABLES } from '../../../core/db/schema';
import type { Tx } from './fluxerWrites';
import { idOf, type StoredRow } from './kvRows';
import type { KvRow, ReplyTarget } from './plan';
import type { DoneCopy } from './sources';
import {
    planThread,
    type FileMove,
    type ThreadCopy,
    type ThreadStats,
    type ThreadPlan,
} from './threadPlan';

/** Threads handled per run at most (261 on 2026-11-27). */
export const MAX_THREADS = 2_000;
/** Rows read per thread at most: far above the largest thread's. */
const MAX_ROWS = 200_000;

const CHANNEL_TABLES = [
    'messages',
    'message_reactions',
    'channel_pins',
    'attachment_lookup',
    'attachment_decay_by_id',
    'attachment_decay_by_expiry',
    'messages_by_author_id_v2',
    'read_states',
    'channels',
    'channel_state',
    'channel_message_buckets',
    'channel_empty_buckets',
];
const THREAD_TABLES = [
    'thread_state',
    'thread_stats',
    'threads_by_parent',
    'active_threads_by_guild',
    'archived_threads_by_parent',
    'thread_members',
    'thread_members_by_user',
];

/** Every Fluxer row that names thread `oldId`, locked for the move. */
export async function threadRows(tx: Tx, oldId: string): Promise<StoredRow[]> {
    const rows = await tx.rows<StoredRow>(
        `SELECT table_name, partition_key, row_key, row_data, sort_id::text AS sort_id
         FROM fluxer_kv
         WHERE (table_name = ANY($2::text[]) AND row_data->'channel_id'->>'value' = $1)
            OR (table_name = ANY($3::text[]) AND row_data->'thread_id'->>'value' = $1)
            OR (table_name = 'messages' AND row_data->'message_reference'->'channel_id'->>'value' = $1)
            OR (table_name = 'channels' AND row_data->'last_message_id'->>'value' = $1)
            OR (table_name = 'user_guild_settings' AND strpos((row_data->'channel_overrides')::text, $4) > 0)
         LIMIT $5 FOR UPDATE`,
        [oldId, CHANNEL_TABLES, THREAD_TABLES, `"${oldId}"`, MAX_ROWS + 1]
    );
    if (rows.length > MAX_ROWS) throw new Error('Thread row limit exceeded');
    const seen = new Set<string>();
    return rows.filter((r) => {
        const key = `${r.table_name}\u0000${r.row_key}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

type Row = Record<string, unknown>;

function text(row: Row, key: string): string {
    const value = row[key];
    if (typeof value !== 'string' || value === '')
        throw new Error(`rewrite: ${key} missing`);
    return value;
}

type ReverseMove = () => Promise<void>;

const references = [
    [TABLES.objectMap, 'fluxerId', 'uuid'],
    [TABLES.historyJobs, 'fluxerId', 'uuid'],
    [TABLES.threadMessages, 'fluxerThreadId', 'bigint'],
] as const;

async function moveReferences(
    db: Sequelize,
    transaction: Transaction,
    oldId: string,
    newId: string,
    link: string
) {
    const affected: string[][] = [];
    for (const [table, column] of references) {
        const scoped = table === TABLES.objectMap;
        const filter = scoped
            ? `AND kind='thread' AND "guildLinkId"=$3 AND "createdBySync" AND state='active'`
            : '';
        const rows = await db.query<{ id: string }>(
            `UPDATE ${table} SET "${column}"=$2 WHERE "${column}"=$1 ${filter} RETURNING id::text`,
            {
                bind: scoped ? [oldId, newId, link] : [oldId, newId],
                transaction,
                type: QueryTypes.SELECT,
            }
        );
        affected.push(rows.map((row) => text(row, 'id')));
    }
    return affected;
}

async function restoreReferences(
    db: Sequelize,
    transaction: Transaction,
    oldId: string,
    newId: string,
    affected: string[][]
) {
    for (const [index, [table, column, type]] of references.entries()) {
        const ids = affected[index];
        if (!ids.length) continue;
        const [, count] = await db.query(
            `UPDATE ${table} SET "${column}"=$1 WHERE "${column}"=$2 AND id=ANY($3::${type}[])`,
            { bind: [oldId, newId, ids], transaction, type: QueryTypes.UPDATE }
        );
        if (count !== ids.length) throw new Error('Incomplete thread reversal');
    }
}

async function moveHistory(
    db: Sequelize,
    transaction: Transaction,
    oldId: string,
    newId: string,
    done: readonly DoneCopy[]
) {
    const history = await db.query<Row>(
        `SELECT "discordMessageId","fluxerTargetId","fluxerMessageId","formerFluxerMessageId",
            native,"nativeReply","contentHash" FROM ${TABLES.historyMessages}
         WHERE "fluxerTargetId"=$1 FOR UPDATE`,
        { bind: [oldId], transaction, type: QueryTypes.SELECT }
    );

    const run = (sql: string, bind: unknown[]) =>
        db.query(sql, {
            bind,
            transaction,
            type: QueryTypes.UPDATE,
        });
    if (done.length > 0) {
        await run(
            `UPDATE ${TABLES.historyMessages} h
             SET "formerFluxerMessageId" = h."fluxerMessageId",
                 "fluxerMessageId" = h."discordMessageId", native = true,
                 "nativeReply" = d."nativeReply", "contentHash" = d."contentHash"
             FROM jsonb_to_recordset($1::jsonb)
               AS d("discordMessageId" text, "oldFluxerMessageId" text,
                    "nativeReply" boolean, "contentHash" text)
             WHERE h."discordMessageId" = d."discordMessageId"
               AND h."fluxerMessageId" = d."oldFluxerMessageId"`,
            [JSON.stringify(done)]
        );
    }
    await run(
        `UPDATE ${TABLES.historyMessages} SET "fluxerTargetId" = $2 WHERE "fluxerTargetId" = $1`,
        [oldId, newId]
    );
    return history;
}

async function restoreHistory(
    db: Sequelize,
    transaction: Transaction,
    newId: string,
    history: Row[]
) {
    if (!history.length) return;
    const [, count] = await db.query(
        `UPDATE ${TABLES.historyMessages} h SET "fluxerTargetId"=p."fluxerTargetId",
            "fluxerMessageId"=p."fluxerMessageId","formerFluxerMessageId"=p."formerFluxerMessageId",
            native=p.native,"nativeReply"=p."nativeReply","contentHash"=p."contentHash"
         FROM jsonb_populate_recordset(NULL::${TABLES.historyMessages},$1::jsonb) p
         WHERE h."discordMessageId"=p."discordMessageId" AND h."fluxerTargetId"=$2`,
        {
            bind: [JSON.stringify(history), newId],
            transaction,
            type: QueryTypes.UPDATE,
        }
    );
    if (count !== history.length)
        throw new Error('Incomplete message reversal');
}

/** BananaFederation's side of the thread move. */
export class BridgeThreads {
    constructor(private readonly db: Sequelize) {}

    /** Fluxer thread ID → its Discord thread's ID, for threads guild-sync made. */
    async threadMap(
        fluxerThreads: ReadonlySet<string>
    ): Promise<Map<string, string>> {
        const rows = await this.db.query<Row>(
            `SELECT DISTINCT "fluxerId", "discordId" FROM ${TABLES.objectMap}
             WHERE kind = 'thread' AND state='active' AND "createdBySync" AND "fluxerId" IS NOT NULL AND "discordId" IS NOT NULL ORDER BY "fluxerId"`,
            { type: QueryTypes.SELECT }
        );
        const map = new Map<string, string>();
        for (const r of rows) {
            const from = text(r, 'fluxerId');
            const to = text(r, 'discordId');
            if (fluxerThreads.has(from) && BigInt(to) < BigInt(from))
                map.set(from, to);
        }
        return map;
    }

    async scopeFor(oldId: string, newId: string, rows: StoredRow[]) {
        const states = rows.filter((r) => r.table_name === 'thread_state');
        const state = states[0]?.row_data;
        const guild = state && idOf(state.guild_id);
        const parent = state && idOf(state.parent_id);
        if (
            states.length !== 1 ||
            !guild ||
            !parent ||
            idOf(state.thread_id) !== oldId
        )
            throw new Error('Invalid thread scope');
        const links = await this.db.query<Row>(
            `
            SELECT m."guildLinkId", cl."fluxerWebhookId"
            FROM ${TABLES.objectMap} m JOIN guild_links g ON g.id=m."guildLinkId"
            JOIN channel_links cl ON cl."guildLinkId"=g.id
            WHERE m.kind='thread' AND m.state='active' AND m."createdBySync"
            AND m."fluxerId"=$1 AND m."discordId"=$2
            AND g."fluxerGuildId"=$3 AND cl."fluxerChannelId"=$4 LIMIT 2`,
            { bind: [oldId, newId, guild, parent], type: QueryTypes.SELECT }
        );
        if (links.length !== 1)
            throw new Error('Missing or ambiguous thread ownership');
        return {
            guild,
            link: text(links[0], 'guildLinkId'),
            hook: text(links[0], 'fluxerWebhookId'),
        };
    }

    async copiesIn(fluxerThreadId: string): Promise<Map<string, ThreadCopy>> {
        const rows = await this.db.query<Row>(
            `SELECT h."fluxerMessageId", h."discordMessageId", h."webhookId", a.raw
             FROM ${TABLES.historyMessages} h
             LEFT JOIN ${TABLES.archiveMessages} a ON a."messageId" = h."discordMessageId"
             WHERE h."fluxerTargetId" = $1 AND NOT h.native AND h."fluxerMessageId" IS NOT NULL
             LIMIT $2`,
            { bind: [fluxerThreadId, MAX_ROWS], type: QueryTypes.SELECT }
        );
        return new Map(
            rows.map((r) => [
                text(r, 'fluxerMessageId'),
                {
                    discordMessageId: text(r, 'discordMessageId'),
                    webhookId: text(r, 'webhookId'),
                    raw: r.raw ?? null,
                },
            ])
        );
    }

    async archived(discordMessageId: string): Promise<unknown> {
        const rows = await this.db.query<Row>(
            `SELECT raw FROM ${TABLES.archiveMessages} WHERE "messageId" = $1`,
            { bind: [discordMessageId], type: QueryTypes.SELECT }
        );
        return rows[0]?.raw ?? null;
    }

    /** Where each copied Discord message is once the threads have moved. */
    async replyTargets(
        threads: ReadonlyMap<string, string>
    ): Promise<Map<string, ReplyTarget>> {
        const history = await this.db.query<Row>(
            `SELECT "discordMessageId", "fluxerTargetId" FROM ${TABLES.historyMessages}
             WHERE "fluxerMessageId" IS NOT NULL`,
            { type: QueryTypes.SELECT }
        );
        const targets = new Map<string, ReplyTarget>();
        for (const r of history) {
            const channel = text(r, 'fluxerTargetId');
            const id = text(r, 'discordMessageId');
            targets.set(id, {
                fluxerChannelId: threads.get(channel) ?? channel,
                fluxerMessageId: id,
            });
        }
        return targets;
    }

    async emojis(): Promise<Map<string, string>> {
        const rows = await this.db.query<Row>(
            `SELECT "discordId", "fluxerId" FROM ${TABLES.objectMap}
             WHERE kind = 'emoji' AND state = 'active' AND "discordId" IS NOT NULL AND "fluxerId" IS NOT NULL`,
            { type: QueryTypes.SELECT }
        );
        return new Map(
            rows.map((r) => [text(r, 'discordId'), text(r, 'fluxerId')])
        );
    }

    /** Points BananaFederation's records at the moved thread and its moved copies. */
    async recordThread(
        oldId: string,
        newId: string,
        done: readonly DoneCopy[],
        link: string,
        prepared: (reverse: ReverseMove) => void
    ): Promise<void> {
        return this.db.transaction(async (transaction: Transaction) => {
            const history = await moveHistory(
                this.db,
                transaction,
                oldId,
                newId,
                done
            );
            const affected = await moveReferences(
                this.db,
                transaction,
                oldId,
                newId,
                link
            );
            await this.db.query(
                `DELETE FROM ${TABLES.snapshots} WHERE side = 'fluxer' AND "guildLinkId"=$1`,
                { bind: [link], transaction, type: QueryTypes.DELETE }
            );
            prepared(() =>
                this.db.transaction(async (tx) => {
                    await restoreHistory(this.db, tx, newId, history);
                    await restoreReferences(
                        this.db,
                        tx,
                        oldId,
                        newId,
                        affected
                    );
                })
            );
        });
    }
}

export interface ThreadFluxer {
    threadIds(): Promise<Set<string>>;
    webhookIds(): Promise<Set<string>>;
    /** True when a channel or thread already uses the ID. */
    taken(id: string): Promise<boolean>;
    transaction(work: (tx: Tx) => Promise<void>): Promise<void>;
}

export interface ThreadJobDeps {
    readonly bridge: BridgeThreads;
    readonly fluxer: ThreadFluxer;
    readonly fresh: (side: Side) => Sequelize;
    readonly botUserId: string;
    readonly apply: boolean;
    readonly log: (line: string) => void;
    readonly now: () => Date;
}

function connectionFailure(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const { original, parent, cause } = error as Row;
    for (const value of [error, original, parent, cause]) {
        if (!value || typeof value !== 'object') continue;
        if (value instanceof ConnectionError || value instanceof TimeoutError)
            return true;
        const { code, name, message } = value as Row;
        if (
            typeof code === 'string' &&
            /^(08...|28...|57P0[123]|57014|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)$/.test(
                code
            )
        )
            return true;
        if (
            typeof name === 'string' &&
            /^(Sequelize(Connection|AccessDenied|HostNot|HostUnreachable|InvalidConnection|Timeout)|TimeoutError)/.test(
                name
            )
        )
            return true;
        if (
            typeof message === 'string' &&
            /timed? ?out|connection (?:was )?(?:lost|closed|terminated|refused|reset)|lost connection|authentication failed|socket hang up|client (?:has encountered a connection error|was closed|has already been connected)/i.test(
                message
            )
        )
            return true;
    }
    return false;
}

type Side = 'fluxer' | 'bridge';
interface PendingCommit {
    plan: ThreadPlan;
    link: string;
    reverse: ReverseMove;
    side: Side;
}
interface Attempt {
    pending?: PendingCommit;
    plan?: ThreadPlan;
}

// Match threadIds (Fluxer Tables.ThreadState) or the scoped bridge mapping.
// Lock the matching rows so a still-pending commit cannot look like a rollback.
async function observedId(
    fresh: ThreadJobDeps['fresh'],
    side: Side,
    oldId: string,
    newId: string,
    link: string
): Promise<string | null> {
    const db = fresh(side);
    try {
        const fluxer = side === 'fluxer';
        const rows = await db.query<{ id: string }>(
            fluxer
                ? `SELECT row_data->'thread_id'->>'value' AS id FROM public.fluxer_kv
             WHERE table_name='thread_state' AND row_data->'thread_id'->>'value' IN ($1,$2)
             LIMIT 2 FOR UPDATE`
                : `SELECT "fluxerId" AS id FROM ${TABLES.objectMap}
             WHERE kind='thread' AND state='active' AND "createdBySync"
               AND "guildLinkId"=$1 AND "discordId"=$2 LIMIT 2 FOR UPDATE`,
            {
                bind: fluxer ? [oldId, newId] : [link, newId],
                type: QueryTypes.SELECT,
                retry: { max: 0 },
            }
        );
        return rows.length === 1 ? rows[0].id : null;
    } finally {
        await db.close();
    }
}

export interface ThreadReport extends ThreadStats {
    uncertain: number;
    stopped: boolean;
    reversalFailures: number;
    threads: number;
    movable: number;
    moved: number;
    files: number;
    skipped: Record<string, number>;
    oldThreadIds: string[];
}

/** Moves each guild-sync thread to its Discord ID, with its messages. */
export class ThreadJob {
    readonly fileMoves: FileMove[] = [];
    private readonly report: ThreadReport = {
        uncertain: 0,
        stopped: false,
        reversalFailures: 0,
        threads: 0,
        movable: 0,
        moved: 0,
        files: 0,
        messages: 0,
        copies: 0,
        nativeReplies: 0,
        reactions: 0,
        edited: 0,
        undated: 0,
        skipped: {},
        oldThreadIds: [],
    };

    constructor(private readonly deps: ThreadJobDeps) {}

    get exitCode(): 0 | 1 {
        const { stopped, moved, threads } = this.report;
        return stopped || (this.deps.apply && moved < threads) ? 1 : 0;
    }

    async run(): Promise<ThreadReport> {
        const { bridge, fluxer } = this.deps;
        const threads = await bridge.threadMap(await fluxer.threadIds());
        const targets = await bridge.replyTargets(threads);
        const shared = {
            botUserId: this.deps.botUserId,
            webhookIds: await fluxer.webhookIds(),
            emojis: await bridge.emojis(),
            replyTarget: (id: string) => targets.get(id) ?? null,
        };
        for (const [oldId, newId] of [...threads].slice(0, MAX_THREADS)) {
            this.report.threads++;
            const attempt: Attempt = {};
            try {
                await this.thread(oldId, newId, shared, attempt);
            } catch (error) {
                await this.recover(attempt, oldId, newId, error);
                if (this.report.stopped) break;
            }
        }

        return this.report;
    }

    private async shouldReverse(
        pending: PendingCommit,
        oldId: string,
        newId: string
    ): Promise<boolean> {
        const { side, link, plan } = pending;
        let id: string | null;
        try {
            id = await observedId(this.deps.fresh, side, oldId, newId, link);
        } catch {
            id = null;
        }
        if (id !== oldId && id !== newId) {
            this.report.uncertain++;
            this.deps.log(`THREAD_MOVE_UNCERTAIN old=${oldId} new=${newId}`);
            return false;
        }
        if (side === 'fluxer' && id === newId) {
            this.complete(plan, oldId, newId, true);
            return false;
        }
        if (side === 'bridge' && id === oldId) {
            this.deps.log(
                `thread ${oldId}: bridge rollback confirmed after a connection error, stopping`
            );
            return false;
        }
        return true;
    }

    private async recover(
        attempt: Attempt,
        oldId: string,
        newId: string,
        error: unknown
    ): Promise<void> {
        this.report.stopped = connectionFailure(error);
        const { pending } = attempt;
        if (
            pending &&
            this.report.stopped &&
            !(await this.shouldReverse(pending, oldId, newId))
        )
            return;
        if (pending && (pending.side === 'fluxer' || this.report.stopped)) {
            try {
                await pending.reverse();
            } catch (reversalError) {
                this.report.stopped ||= connectionFailure(reversalError);
                this.report.reversalFailures++;
                this.deps.log(
                    `THREAD_REVERSAL_FAILED old=${oldId} new=${newId} Fluxer rolled back, verify bridge state`
                );
                return;
            }
        }
        if (this.report.stopped) {
            this.deps.log(
                `thread ${oldId}: database connection failure, stopping`
            );
            return;
        }
        const reason = error instanceof Error ? error.message : String(error);
        this.report.skipped[reason] = (this.report.skipped[reason] ?? 0) + 1;
        this.deps.log(`thread ${oldId} skipped: ${reason}`);
    }

    private async thread(
        oldId: string,
        newId: string,
        shared: Omit<
            Parameters<typeof planThread>[0],
            'oldId' | 'newId' | 'copies' | 'starterRaw' | 'rows' | 'now'
        >,
        attempt: Attempt
    ): Promise<void> {
        const { bridge, fluxer } = this.deps;
        if (await fluxer.taken(newId))
            throw new Error('new thread ID is taken');
        const copies = await bridge.copiesIn(oldId);
        const starterRaw = await bridge.archived(newId);

        await fluxer.transaction(async (tx) => {
            const rows = await threadRows(tx, oldId);
            const scope = await bridge.scopeFor(oldId, newId, rows);
            if (!shared.webhookIds.has(scope.hook))
                throw new Error('Unknown thread webhook');
            const plan = planThread({
                ...shared,
                webhookIds: new Set([scope.hook]),
                oldId,
                newId,
                copies,
                starterRaw,
                rows,
                now: this.deps.now(),
            });
            this.report.movable++;
            attempt.plan = plan;
            if (!this.deps.apply) return;
            await writeThread(tx, plan, scope.guild);
            // Capture the reversal before COMMIT so a lost acknowledgement is recoverable.
            await bridge.recordThread(
                oldId,
                newId,
                plan.done,
                scope.link,
                (reverse) => {
                    attempt.pending = {
                        plan,
                        link: scope.link,
                        reverse,
                        side: 'bridge',
                    };
                }
            );
            if (!attempt.pending) throw new Error('Missing bridge reversal');
            attempt.pending.side = 'fluxer';
        });
        attempt.pending = undefined;
        if (!attempt.plan) throw new Error('Missing thread plan');
        this.complete(attempt.plan, oldId, newId, false);
    }

    private complete(
        completed: ThreadPlan,
        oldId: string,
        newId: string,
        confirmed: boolean
    ): void {
        this.count(completed.stats, completed.files);
        if (!this.deps.apply) return;
        this.report.moved++;
        this.report.oldThreadIds.push(oldId);
        this.deps.log(
            `thread ${oldId} -> ${newId}: ${completed.done.length} copies${confirmed ? ', commit confirmed after a connection error, stopping' : ''}`
        );
    }

    private count(stats: ThreadStats, files: readonly FileMove[]): void {
        for (const key of Object.keys(stats) as (keyof ThreadStats)[]) {
            this.report[key] += stats[key];
        }
        this.report.files += files.length;
        for (const file of files) this.fileMoves.push(file);
    }
}

async function writeThread(
    tx: Tx,
    plan: ThreadPlan,
    guild: string
): Promise<void> {
    await deleteRows(tx, plan.deletes);
    await insertStrict(tx, plan.inserts);
    await tx.run(
        `UPDATE fluxer_kv SET row_data = row_data - 'search_backfilled_at', updated_at = now()
         WHERE table_name = 'guild_thread_state' AND row_data->'guild_id'->>'value'=$1`,
        [guild]
    );
}

/** Inserts rows; an existing key fails the transaction, so nothing is lost. */
async function insertStrict(tx: Tx, rows: readonly KvRow[]): Promise<void> {
    const BATCH = 2_000;
    for (let i = 0; i < rows.length; i += BATCH) {
        const records = rows.slice(i, i + BATCH).map((r) => ({
            t: r.tableName,
            p: r.partitionKey,
            k: r.rowKey,
            d: r.rowData,
            s: r.sortId,
        }));
        await tx.run(
            `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data, sort_id, updated_at)
             SELECT r.t, r.p, r.k, r.d, r.s::bigint, now()
             FROM jsonb_to_recordset($1::jsonb) AS r(t text, p text, k text, d jsonb, s text)`,
            [JSON.stringify(records)]
        );
    }
}

async function deleteRows(
    tx: Tx,
    rows: readonly { table: string; key: string }[]
): Promise<void> {
    if (rows.length === 0) return;
    await tx.run(
        `DELETE FROM fluxer_kv kv USING jsonb_to_recordset($1::jsonb) AS d("table" text, "key" text)
         WHERE kv.table_name = d."table" AND kv.row_key = d."key"`,
        [JSON.stringify(rows)]
    );
}

/** Fluxer queries for the thread job, on the owner's connection. */
export function threadFluxer(
    db: Sequelize,
    tx: (t: Transaction) => Tx
): ThreadFluxer {
    const rows = <T extends object>(sql: string, bind: unknown[] = []) =>
        db.query<T>(sql, { bind, type: QueryTypes.SELECT });
    return {
        threadIds: async () =>
            new Set(
                (
                    await rows<{ id: string }>(
                        `SELECT row_data->'thread_id'->>'value' AS id FROM fluxer_kv WHERE table_name = 'thread_state'`
                    )
                ).map((r) => r.id)
            ),
        webhookIds: async () =>
            new Set(
                (
                    await rows<{ id: string }>(
                        `SELECT row_data->'webhook_id'->>'value' AS id FROM fluxer_kv WHERE table_name = 'webhooks'`
                    )
                ).map((r) => r.id)
            ),
        taken: async (id) =>
            (
                await rows<{ n: number }>(
                    `SELECT count(*)::int AS n FROM fluxer_kv
                     WHERE table_name IN ('channels', 'thread_state', 'channel_state')
                       AND (row_data->'channel_id'->>'value' = $1 OR row_data->'thread_id'->>'value' = $1)`,
                    [id]
                )
            )[0]?.n !== 0,
        transaction: (work) => db.transaction((t) => work(tx(t))),
    };
}

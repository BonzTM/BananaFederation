import { randomUUID } from 'node:crypto';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import {
    OBJECT_KINDS,
    PLAN_STATUSES,
    SYNC_DIRECTIONS,
    SYNC_MODES,
    TABLES,
    type ObjectKind,
    type ObjectState,
    type PlanStatus,
    type SnapshotSide,
    type SyncDirection,
    type SyncMode,
} from '../../core/db/schema';
import type { MissingUpdate, GuardSettings } from './guards';
import type { ShrinkLimits } from './health';
import { INTENT_WINDOW_MS, MAX_INTENTS, type CreateIntent } from './adopt';
import type { JsonValue, MapRow, SyncKind } from '../../core/mapping/ops';
import type { Plan, PlanBody } from './plan';
import type { DestMissingUpdate } from './restore';
import type { GuildSnapshot } from '../../core/mapping/snapshot';
import { countObjects } from '../../core/mapping/snapshot';
import { PostgresLeaderLock, LEADER_LOCK_KEY } from '../../core/db/leaderLock';
import {
    StoreDataError,
    type Row,
    oneOf,
    int,
    optionalId,
} from '../../core/db/storeData';
import {
    PostgresObjectMap,
    MAX_MAP_ROWS,
    type AppliedFields,
    type NewMapping,
    type MappedCounts,
} from '../../core/mapping/objectMap';
import {
    PostgresThreadMessages,
    type ThreadMessage,
} from '../../core/mapping/threadMessages';
import { PostgresThreadStore, type ThreadRelayStore } from '../threads';

export { StoreDataError };

/** `addon_settings` for one guild link. */
export interface SyncSettings extends GuardSettings, ShrinkLimits {
    readonly mode: SyncMode;
    readonly direction: SyncDirection;
    readonly killSwitch: boolean;
    /** The source-side channel for plans and admin commands, if set. */
    readonly adminChannelId: string | null;
    /** The pending plan an admin approved. Used once, then cleared. */
    readonly approvedPlanId: string | null;
    /** Revert Fluxer edits to managed fields instead of reporting drift. */
    readonly enforceDrift: boolean;
}

/** Where guild-sync's live status message for a link was posted. */
export interface StatusMessageRef {
    readonly channelId: string;
    readonly messageId: string;
}

/** One `addon_audit_log` row: a write that was attempted. */
export interface AuditEntry {
    readonly planId: string;
    readonly guildLinkId: string;
    readonly op: string;
    readonly kind: ObjectKind;
    readonly sourceId: string | null;
    readonly destId: string | null;
    readonly before: JsonValue | null;
    readonly after: JsonValue | null;
    /**
     * 'intent' marks a create about to be sent, and 'refused' a create the
     * platform then refused outright (adopt.ts).
     */
    readonly result: 'ok' | 'failed' | 'intent' | 'refused';
}

/** A Fluxer thread copy that a thread reset deletes (threadReset.ts). */
export interface CopiedThread {
    /** Its `addon_object_map` row. */
    readonly rowId: string;
    readonly discordId: string;
    readonly fluxerId: string;
}

/** How a thread reset ended for one thread, for its audit row. */
export interface ThreadResetAudit {
    /** Groups the audit rows of one reset run. */
    readonly runId: string;
    /** True when Fluxer answered 404: the thread was gone already. */
    readonly gone: boolean;
}

/** Rows a thread reset removed or reset for one thread, by table. */
export interface ThreadResetCleared {
    readonly mapRows: number;
    readonly threadMessages: number;
    readonly parkedMessages: number;
    readonly historyMessages: number;
    readonly historyJobs: number;
    /** Create intents answered with a refusal (adopt.ts). */
    readonly intents: number;
}

/** A copy deleted on Fluxer whose row a restore forgets (restore.ts). */
export interface RestoreTarget {
    /** Its `addon_object_map` row. */
    readonly rowId: string;
    readonly kind: SyncKind;
    readonly discordId: string;
    readonly fluxerId: string;
    /** For a channel: the thread copies sync created in it. */
    readonly threads: readonly CopiedThread[];
}

/** Rows a restore removed or reset, by table. All zero when it changed. */
export interface RestoreCleared extends ThreadResetCleared {
    /** Thread copies forgotten with a restored channel. */
    readonly threads: number;
}

/** Adds up what several forgets cleared, table by table. */
function sumCleared(
    parts: readonly Readonly<Record<keyof ThreadResetCleared, number>>[]
): Record<keyof ThreadResetCleared, number> {
    const total = noneCleared();
    for (const part of parts) {
        for (const key of Object.keys(total) as (keyof ThreadResetCleared)[]) {
            total[key] += part[key];
        }
    }
    return total;
}

/** The database access one cycle needs. The cycle depends only on this. */
export interface GuildSyncStore {
    /**
     * Runs `fn` while holding a leader lock (guard 12), or not at all. Each
     * add-on loop uses its own key, so they never wait on one another.
     * `fn` gets a check that the lock is still held, for long runs.
     */
    withLeaderLock<T>(
        holder: string,
        fn: (held: () => Promise<boolean>) => Promise<T>,
        key?: number
    ): Promise<{ ran: true; value: T } | { ran: false }>;
    loadSettings(guildLinkId: string): Promise<SyncSettings>;
    loadObjectMap(guildLinkId: string): Promise<MapRow[]>;
    lastSnapshot(
        guildLinkId: string,
        side: SnapshotSide,
        healthyOnly: boolean
    ): Promise<GuildSnapshot | null>;
    saveSnapshot(
        guildLinkId: string,
        snapshot: GuildSnapshot,
        healthy: boolean,
        takenAt: Date
    ): Promise<void>;
    /**
     * Replaces the payload of the newest healthy snapshot of the
     * snapshot's side, when only thread activity changed: history import
     * orders threads by it, and a new row per message would pile up.
     */
    refreshSnapshot(
        guildLinkId: string,
        snapshot: GuildSnapshot
    ): Promise<void>;
    saveMissing(updates: readonly MissingUpdate[], now: Date): Promise<void>;
    savePlan(plan: Plan, now: Date): Promise<void>;
    removalsSince(guildLinkId: string, since: Date): Promise<number>;
    pruneSnapshots(before: Date): Promise<void>;
    /**
     * Deletes plans saved before `before`, keeping per link the newest
     * PLANS_KEPT_PER_LINK plans and the newest pending-approval plan, and
     * the plan an admin approved. Returns how many went.
     */
    prunePlans(before: Date): Promise<number>;
    /** Create intents recorded since `since`, newest first, bounded. */
    createIntents(guildLinkId: string, since: Date): Promise<CreateIntent[]>;
    /**
     * Deletes tombstoned map rows. A row is tombstoned only once its
     * destination object is confirmed deleted, so nothing reads it again;
     * the audit log keeps the record.
     */
    pruneTombstoned(before: Date): Promise<number>;
    /** Records ownership of a destination object (guard 1). */
    insertMapping(mapping: NewMapping, now: Date): Promise<MapRow>;
    /** Records the fields a successful update wrote. */
    saveApplied(rowId: string, fields: AppliedFields, now: Date): Promise<void>;
    audit(entry: AuditEntry, now: Date): Promise<void>;
    setPlanStatus(
        planId: string,
        status: PlanStatus,
        abortReason: string | null,
        now: Date
    ): Promise<void>;
    setMode(guildLinkId: string, mode: SyncMode, now: Date): Promise<void>;
    setKillSwitch(guildLinkId: string, on: boolean, now: Date): Promise<void>;
    setEnforceDrift(guildLinkId: string, on: boolean, now: Date): Promise<void>;
    setAdminChannel(
        guildLinkId: string,
        channelId: string | null,
        now: Date
    ): Promise<void>;
    /** Stores or clears the one plan an admin approved. */
    setApprovedPlan(
        guildLinkId: string,
        planId: string | null,
        now: Date
    ): Promise<void>;
    /** Marks a map row archived or tombstoned after a removal. */
    setRowState(rowId: string, state: ObjectState, now: Date): Promise<void>;
    lastPlan(guildLinkId: string): Promise<Plan | null>;
    getPlan(planId: string): Promise<Plan | null>;
    /** The saved status message, or null before the first one is posted. */
    loadStatusMessage(guildLinkId: string): Promise<StatusMessageRef | null>;
    /** Saves or clears the status message's place. */
    saveStatusMessage(
        guildLinkId: string,
        ref: StatusMessageRef | null
    ): Promise<void>;
    /** Active object map rows by kind, for the status message. */
    countMapped(guildLinkId: string): Promise<MappedCounts>;
    /**
     * Forgets a thread copy after a thread reset deleted its Fluxer thread,
     * in one transaction: deletes its map row (only an active thread row
     * created by sync with these IDs), its relayed message pairs, its
     * parked replies and its imported history messages; puts its history
     * job back to a fresh pending state; answers its create intents with a
     * refusal, so the next create is never adopted onto the deleted
     * thread; and writes the audit row.
     */
    forgetCopiedThread(
        guildLinkId: string,
        thread: CopiedThread,
        audit: ThreadResetAudit,
        now: Date
    ): Promise<ThreadResetCleared>;
    /** Saves the destination absence counters (restore.ts). */
    saveDestMissing(
        updates: readonly DestMissingUpdate[],
        now: Date
    ): Promise<void>;
    /** Restores written since `since`, from the audit log. */
    restoresSince(guildLinkId: string, since: Date): Promise<number>;
    /**
     * Forgets a copy deleted on Fluxer, so the next cycle creates it
     * again, in one transaction: deletes its map row (only the active row
     * created by sync with this kind and these IDs; when that row changed,
     * nothing else is done and every count is zero); answers its create
     * intents with a refusal, so the create is never adopted onto an
     * object a person made; for a thread, clears what forgetCopiedThread
     * clears; for a channel, puts its history job back to a fresh pending
     * state, deletes its imported history messages and forgets its thread
     * copies the same way; and writes a RESTORE_OP audit row.
     */
    restoreCopy(
        guildLinkId: string,
        target: RestoreTarget,
        runId: string,
        now: Date
    ): Promise<RestoreCleared>;
}

/** Parses an `addon_settings` row. Rows are validated, not trusted. */
export function parseSettings(row: Row): SyncSettings {
    if (typeof row.killSwitch !== 'boolean') {
        throw new StoreDataError('killSwitch is not a boolean');
    }
    if (typeof row.enforceDrift !== 'boolean') {
        throw new StoreDataError('enforceDrift is not a boolean');
    }
    return {
        mode: oneOf(SYNC_MODES, row.mode, 'mode'),
        direction: oneOf(SYNC_DIRECTIONS, row.direction, 'direction'),
        killSwitch: row.killSwitch,
        enforceDrift: row.enforceDrift,
        adminChannelId: optionalId(
            row.adminChannelId ?? null,
            'adminChannelId'
        ),
        approvedPlanId: optionalId(
            row.approvedPlanId ?? null,
            'approvedPlanId'
        ),
        shrinkPercent: int(row.shrinkPercent, 'shrinkPercent'),
        shrinkMinObjects: int(row.shrinkMinObjects, 'shrinkMinObjects'),
        confirmChecks: int(row.confirmChecks, 'confirmChecks'),
        confirmMinutes: int(row.confirmMinutes, 'confirmMinutes'),
        gracePeriodDays: int(row.gracePeriodDays, 'gracePeriodDays'),
        deleteBudgetPerCycle: int(
            row.deleteBudgetPerCycle,
            'deleteBudgetPerCycle'
        ),
        deleteBudgetPerDay: int(row.deleteBudgetPerDay, 'deleteBudgetPerDay'),
        writeCapPerCycle: int(row.writeCapPerCycle, 'writeCapPerCycle'),
    };
}

const PLAN_LISTS = ['ops', 'deferred', 'findings'] as const;

/** Parses an `addon_plans` row. The body is checked at its top level. */
export function parsePlan(row: Row): Plan {
    const body = row.ops;
    if (
        typeof row.id !== 'string' ||
        typeof row.guildLinkId !== 'string' ||
        typeof body !== 'object' ||
        body === null
    ) {
        throw new StoreDataError('plan row is malformed');
    }
    for (const key of PLAN_LISTS) {
        if (!Array.isArray((body as Row)[key])) {
            throw new StoreDataError(`plan body has no ${key} list`);
        }
    }
    return {
        id: row.id,
        guildLinkId: row.guildLinkId,
        direction: oneOf(SYNC_DIRECTIONS, row.direction, 'direction'),
        status: oneOf(PLAN_STATUSES, row.status, 'status'),
        body: body as PlanBody,
        abortReason: optionalId(row.abortReason, 'abortReason'),
    };
}

const SNAPSHOT_ARRAYS = ['roles', 'channels', 'emojis', 'stickers'] as const;

/**
 * Checks the top-level shape of a stored snapshot. Only the bridge writes
 * this column, so a shallow check catches corruption and old formats.
 */
export function parseSnapshot(payload: unknown): GuildSnapshot {
    if (typeof payload !== 'object' || payload === null) {
        throw new StoreDataError('snapshot payload is not an object');
    }
    const snap = payload as Row;
    if (
        typeof snap.guildId !== 'string' ||
        typeof snap.everyoneRoleId !== 'string'
    ) {
        throw new StoreDataError('snapshot payload has no guild IDs');
    }
    for (const key of SNAPSHOT_ARRAYS) {
        if (!Array.isArray(snap[key])) {
            throw new StoreDataError(`snapshot payload has no ${key} list`);
        }
    }
    // Snapshots saved before threads and forum tags lack those fields.
    const channels = (snap.channels as Row[]).map((channel) =>
        Array.isArray(channel.tags) ? channel : { ...channel, tags: [] }
    );
    return {
        ...snap,
        channels,
        threads: Array.isArray(snap.threads) ? snap.threads : [],
        threadGaps: Array.isArray(snap.threadGaps) ? snap.threadGaps : [],
    } as unknown as GuildSnapshot;
}

/** Plans kept per link however old: `sync status` and debugging use them. */
export const PLANS_KEPT_PER_LINK = 20;

/** A create-intent audit row, or nothing when it is malformed. */
function parseIntent(row: Row): CreateIntent[] {
    const after = row.after as { name?: unknown; refused?: unknown } | null;
    const kind = OBJECT_KINDS.find((k) => k === row.kind);
    if (
        !kind ||
        kind === 'overwrite' ||
        typeof row.sourceId !== 'string' ||
        typeof after?.name !== 'string' ||
        !(row.at instanceof Date)
    ) {
        return [];
    }
    return [
        {
            kind: kind as SyncKind,
            sourceId: row.sourceId,
            name: after.name,
            at: row.at,
            refused: after.refused === true,
        },
    ];
}

/** A status message reference from a settings row, or null. */
export function parseStatusMessage(row: Row): StatusMessageRef | null {
    const channelId = optionalId(
        row.statusChannelId ?? null,
        'statusChannelId'
    );
    const messageId = optionalId(
        row.statusMessageId ?? null,
        'statusMessageId'
    );
    return channelId && messageId ? { channelId, messageId } : null;
}

/** Rows a DELETE removed, from the pg result Sequelize passes back. */
function rowCount(meta: unknown): number {
    const count = (meta as { rowCount?: unknown } | null)?.rowCount;
    return typeof count === 'number' ? count : 0;
}

/**
 * Rows a write touched. Sequelize passes the pg result for most raw
 * statements, but the row count itself for an INSERT.
 */
function touchedRows(meta: unknown): number {
    return typeof meta === 'number' ? meta : rowCount(meta);
}

/** What the forget statements bind: one map row and its cleanup. */
interface ForgetInput {
    readonly linkId: string;
    readonly kind: SyncKind;
    readonly rowId: string;
    readonly discordId: string;
    readonly fluxerId: string;
    /** Groups the audit rows of one run: a reset run or a plan. */
    readonly runId: string;
    readonly now: Date;
}

type ForgetStatement = {
    readonly sql: string;
    readonly bind: (input: ForgetInput) => unknown[];
};

/** What a forget can clear, by table. */
type ForgetKey = keyof ThreadResetCleared;

/**
 * The statements that forget one copied object, keyed by what they count.
 * The map row goes only when it is still the active row created by sync
 * with exactly these IDs and this kind. The history statements match the
 * kind's history job (channels and threads); the message statements are
 * run for threads only.
 */
const FORGET: Readonly<Record<ForgetKey, ForgetStatement>> = {
    mapRows: {
        sql: `DELETE FROM ${TABLES.objectMap}
            WHERE id = $1 AND "guildLinkId" = $2 AND "discordId" = $3 AND "fluxerId" = $4
              AND kind = $5 AND state = 'active' AND "createdBySync"`,
        bind: (i) => [i.rowId, i.linkId, i.discordId, i.fluxerId, i.kind],
    },
    threadMessages: {
        sql: `DELETE FROM ${TABLES.threadMessages}
            WHERE "guildLinkId" = $1 AND ("discordThreadId" = $2 OR "fluxerThreadId" = $3)`,
        bind: (i) => [i.linkId, i.discordId, i.fluxerId],
    },
    // Parked rows carry no link; snowflakes are unique across guilds.
    parkedMessages: {
        sql: `DELETE FROM ${TABLES.parkedMessages}
            WHERE (side = 'discord' AND "threadId" = $1) OR (side = 'fluxer' AND "threadId" = $2)`,
        bind: (i) => [i.discordId, i.fluxerId],
    },
    historyMessages: {
        sql: `DELETE FROM ${TABLES.historyMessages} WHERE "jobId" IN (
            SELECT id FROM ${TABLES.historyJobs}
            WHERE "guildLinkId" = $1 AND kind = $3 AND "discordId" = $2)`,
        bind: (i) => [i.linkId, i.discordId, i.kind],
    },
    // Every column back to its value from ensureJob (history/store.ts).
    historyJobs: {
        sql: `UPDATE ${TABLES.historyJobs} SET
              status = 'pending', "fluxerId" = NULL, "cutoffId" = NULL, "checkpointId" = '0',
              "catchUps" = 0, imported = 0, failures = 0, retries = 0, "failingId" = NULL,
              "retryAt" = NULL, skipped = 0, "skipStreak" = 0, "streakFromId" = NULL,
              "messageCount" = NULL, "attachmentCount" = NULL, "surveyedAt" = NULL,
              "importWebhookId" = NULL, "importWebhookToken" = NULL, "archiveThreadId" = NULL,
              "lastError" = NULL, "updatedAt" = $3
            WHERE "guildLinkId" = $1 AND kind = $4 AND "discordId" = $2`,
        bind: (i) => [i.linkId, i.discordId, i.now, i.kind],
    },
    // One refusal per intent name still in the adoption window (adopt.ts).
    intents: {
        sql: `INSERT INTO ${TABLES.auditLog} ("planId", "guildLinkId", op, kind, "sourceId", "destId", before, after, result, at)
            SELECT $3, $1, 'create-intent', $7, $2, NULL, NULL,
                   jsonb_build_object('name', named.name, 'refused', true), 'refused', $4
            FROM (SELECT DISTINCT after->>'name' AS name FROM ${TABLES.auditLog}
                  WHERE "guildLinkId" = $1 AND op = 'create-intent' AND kind = $7
                    AND "sourceId" = $2 AND result = 'intent' AND at >= $5
                    AND after->>'name' IS NOT NULL
                  LIMIT $6) named`,
        bind: (i) => [
            i.linkId,
            i.discordId,
            i.runId,
            i.now,
            new Date(i.now.getTime() - INTENT_WINDOW_MS),
            MAX_INTENTS,
            i.kind,
        ],
    },
};

/** The order a thread's statements run in. The map row goes first. */
const FORGET_THREAD: readonly ForgetKey[] = [
    'mapRows',
    'threadMessages',
    'parkedMessages',
    'historyMessages',
    'historyJobs',
    'intents',
];

/**
 * What forgetting one restored copy runs, by kind. The map row goes
 * first. A channel's history job starts over, so its history is copied
 * into the new channel; the thread rows inside it are forgotten apart.
 */
function forgetSteps(kind: SyncKind): readonly ForgetKey[] {
    if (kind === 'thread') return FORGET_THREAD;
    if (kind === 'channel') {
        return ['mapRows', 'historyMessages', 'historyJobs', 'intents'];
    }
    return ['mapRows', 'intents'];
}

/** Zero for every table a forget can clear. */
function noneCleared(): Record<ForgetKey, number> {
    return {
        mapRows: 0,
        threadMessages: 0,
        parkedMessages: 0,
        historyMessages: 0,
        historyJobs: 0,
        intents: 0,
    };
}

/** The forget input for one thread copy. */
function threadInput(
    linkId: string,
    thread: CopiedThread,
    runId: string,
    now: Date
): ForgetInput {
    return {
        linkId,
        kind: 'thread',
        rowId: thread.rowId,
        discordId: thread.discordId,
        fluxerId: thread.fluxerId,
        runId,
        now,
    };
}

/** The audit op of a thread reset's delete. Not a removal: no budget. */
export const THREAD_RESET_OP = 'reset-delete';

/**
 * The audit op of a restore: a copy deleted on Fluxer whose row was
 * forgotten, so the next cycle creates it again. Not a removal: no delete
 * budget. The daily restore cap counts these rows (restore.ts).
 */
export const RESTORE_OP = 'restore';

/** {@link GuildSyncStore} on the bridge's Postgres database. */
export class PostgresGuildSyncStore
    implements GuildSyncStore, ThreadRelayStore
{
    private readonly leaderLock: PostgresLeaderLock;
    private readonly objectMap: PostgresObjectMap;
    private readonly threadMessages: PostgresThreadMessages;
    private readonly threadStore: PostgresThreadStore;

    constructor(private readonly db: Sequelize) {
        this.leaderLock = new PostgresLeaderLock(db);
        this.objectMap = new PostgresObjectMap(db);
        this.threadMessages = new PostgresThreadMessages(db);
        this.threadStore = new PostgresThreadStore(db);
    }

    withLeaderLock<T>(
        holder: string,
        fn: (held: () => Promise<boolean>) => Promise<T>,
        key = LEADER_LOCK_KEY
    ): Promise<{ ran: true; value: T } | { ran: false }> {
        return this.leaderLock.withLeaderLock(holder, fn, key);
    }

    async loadSettings(guildLinkId: string): Promise<SyncSettings> {
        // Insert-if-missing keeps the defaults in one place: the migration.
        await this.db.query(
            `INSERT INTO ${TABLES.settings} ("guildLinkId", "updatedAt") VALUES ($1, now()) ON CONFLICT ("guildLinkId") DO NOTHING`,
            { bind: [guildLinkId] }
        );
        const rows = await this.db.query<Row>(
            `SELECT * FROM ${TABLES.settings} WHERE "guildLinkId" = $1`,
            { bind: [guildLinkId], type: QueryTypes.SELECT }
        );
        if (rows.length !== 1)
            throw new StoreDataError('settings row is missing');
        return parseSettings(rows[0]);
    }

    loadObjectMap(guildLinkId: string): Promise<MapRow[]> {
        return this.objectMap.loadObjectMap(guildLinkId);
    }

    async lastSnapshot(
        guildLinkId: string,
        side: SnapshotSide,
        healthyOnly: boolean
    ): Promise<GuildSnapshot | null> {
        const rows = await this.db.query<{ payload: unknown }>(
            `SELECT payload FROM ${TABLES.snapshots}
             WHERE "guildLinkId" = $1 AND side = $2 AND (healthy OR NOT $3)
             ORDER BY "takenAt" DESC LIMIT 1`,
            { bind: [guildLinkId, side, healthyOnly], type: QueryTypes.SELECT }
        );
        return rows.length === 0 ? null : parseSnapshot(rows[0].payload);
    }

    async saveSnapshot(
        guildLinkId: string,
        snapshot: GuildSnapshot,
        healthy: boolean,
        takenAt: Date
    ): Promise<void> {
        await this.db.query(
            `INSERT INTO ${TABLES.snapshots} (id, "guildLinkId", side, "takenAt", healthy, "objectCounts", payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
            {
                bind: [
                    randomUUID(),
                    guildLinkId,
                    snapshot.side,
                    takenAt,
                    healthy,
                    JSON.stringify(countObjects(snapshot)),
                    JSON.stringify(snapshot),
                ],
            }
        );
    }

    async refreshSnapshot(
        guildLinkId: string,
        snapshot: GuildSnapshot
    ): Promise<void> {
        await this.db.query(
            `UPDATE ${TABLES.snapshots} SET payload = $3::jsonb
             WHERE id = (
                SELECT id FROM ${TABLES.snapshots}
                WHERE "guildLinkId" = $1 AND side = $2 AND healthy
                ORDER BY "takenAt" DESC LIMIT 1)`,
            {
                bind: [guildLinkId, snapshot.side, JSON.stringify(snapshot)],
            }
        );
    }

    async saveMissing(
        updates: readonly MissingUpdate[],
        now: Date
    ): Promise<void> {
        if (updates.length === 0) return;
        await this.db.transaction(async (transaction) => {
            for (const update of updates) {
                await this.db.query(
                    `UPDATE ${TABLES.objectMap} SET "missingCount" = $2, "missingSince" = $3, "updatedAt" = $4 WHERE id = $1`,
                    {
                        bind: [
                            update.rowId,
                            update.missingCount,
                            update.missingSince,
                            now,
                        ],
                        transaction,
                    }
                );
            }
        });
    }

    async savePlan(plan: Plan, now: Date): Promise<void> {
        await this.db.query(
            `INSERT INTO ${TABLES.plans} (id, "guildLinkId", direction, status, ops, "abortReason", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $7)`,
            {
                bind: [
                    plan.id,
                    plan.guildLinkId,
                    plan.direction,
                    plan.status,
                    JSON.stringify(plan.body),
                    plan.abortReason,
                    now,
                ],
            }
        );
    }

    async removalsSince(guildLinkId: string, since: Date): Promise<number> {
        const [row] = await this.db.query<{ count: string }>(
            `SELECT count(*) AS count FROM ${TABLES.auditLog}
             WHERE "guildLinkId" = $1 AND op IN ('archive', 'hard-delete') AND result = 'ok' AND at >= $2`,
            { bind: [guildLinkId, since], type: QueryTypes.SELECT }
        );
        const count = Number(row?.count);
        if (!Number.isInteger(count))
            throw new StoreDataError('removal count is not a number');
        return count;
    }

    async pruneSnapshots(before: Date): Promise<void> {
        // Keeps the newest healthy snapshot per side: the shrink check and
        // a restore both need it, however old it is.
        await this.db.query(
            `DELETE FROM ${TABLES.snapshots} WHERE "takenAt" < $1 AND id NOT IN (
                SELECT DISTINCT ON ("guildLinkId", side) id FROM ${TABLES.snapshots}
                WHERE healthy ORDER BY "guildLinkId", side, "takenAt" DESC)`,
            { bind: [before] }
        );
    }

    async createIntents(
        guildLinkId: string,
        since: Date
    ): Promise<CreateIntent[]> {
        const rows = await this.db.query<Row>(
            `SELECT kind, "sourceId", after, at FROM ${TABLES.auditLog}
             WHERE "guildLinkId" = $1 AND op = 'create-intent' AND at >= $2
             ORDER BY at DESC LIMIT $3`,
            { bind: [guildLinkId, since, MAX_INTENTS], type: QueryTypes.SELECT }
        );
        return rows.flatMap(parseIntent);
    }

    async prunePlans(before: Date): Promise<number> {
        const [, meta] = await this.db.query(
            `DELETE FROM ${TABLES.plans} WHERE "createdAt" < $1
               AND id NOT IN (
                 SELECT "approvedPlanId" FROM ${TABLES.settings}
                 WHERE "approvedPlanId" IS NOT NULL)
               AND id NOT IN (
                 SELECT id FROM (
                   SELECT id, row_number() OVER (
                     PARTITION BY "guildLinkId" ORDER BY "createdAt" DESC) AS n
                   FROM ${TABLES.plans}) ranked
                 WHERE n <= $2)
               AND id NOT IN (
                 SELECT DISTINCT ON ("guildLinkId") id FROM ${TABLES.plans}
                 WHERE status = 'pending-approval'
                 ORDER BY "guildLinkId", "createdAt" DESC)`,
            { bind: [before, PLANS_KEPT_PER_LINK] }
        );
        return rowCount(meta);
    }

    async pruneTombstoned(before: Date): Promise<number> {
        const [, meta] = await this.db.query(
            `DELETE FROM ${TABLES.objectMap} WHERE state = 'tombstoned' AND "updatedAt" < $1`,
            { bind: [before] }
        );
        return rowCount(meta);
    }

    insertMapping(mapping: NewMapping, now: Date): Promise<MapRow> {
        return this.objectMap.insertMapping(mapping, now);
    }

    saveApplied(
        rowId: string,
        fields: AppliedFields,
        now: Date
    ): Promise<void> {
        return this.objectMap.saveApplied(rowId, fields, now);
    }

    async audit(entry: AuditEntry, now: Date): Promise<void> {
        await this.db.query(
            `INSERT INTO ${TABLES.auditLog} ("planId", "guildLinkId", op, kind, "sourceId", "destId", before, after, result, at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
            {
                bind: [
                    entry.planId,
                    entry.guildLinkId,
                    entry.op,
                    entry.kind,
                    entry.sourceId,
                    entry.destId,
                    JSON.stringify(entry.before),
                    JSON.stringify(entry.after),
                    entry.result,
                    now,
                ],
            }
        );
    }

    async setPlanStatus(
        planId: string,
        status: PlanStatus,
        abortReason: string | null,
        now: Date
    ): Promise<void> {
        await this.db.query(
            `UPDATE ${TABLES.plans} SET status = $2, "abortReason" = $3, "updatedAt" = $4 WHERE id = $1`,
            { bind: [planId, status, abortReason, now] }
        );
    }

    async setMode(
        guildLinkId: string,
        mode: SyncMode,
        now: Date
    ): Promise<void> {
        await this.loadSettings(guildLinkId);
        await this.db.query(
            `UPDATE ${TABLES.settings} SET mode = $2, "updatedAt" = $3 WHERE "guildLinkId" = $1`,
            { bind: [guildLinkId, mode, now] }
        );
    }

    async setKillSwitch(
        guildLinkId: string,
        on: boolean,
        now: Date
    ): Promise<void> {
        await this.loadSettings(guildLinkId);
        await this.db.query(
            `UPDATE ${TABLES.settings} SET "killSwitch" = $2, "updatedAt" = $3 WHERE "guildLinkId" = $1`,
            { bind: [guildLinkId, on, now] }
        );
    }

    async setEnforceDrift(
        guildLinkId: string,
        on: boolean,
        now: Date
    ): Promise<void> {
        await this.loadSettings(guildLinkId);
        await this.db.query(
            `UPDATE ${TABLES.settings} SET "enforceDrift" = $2, "updatedAt" = $3 WHERE "guildLinkId" = $1`,
            { bind: [guildLinkId, on, now] }
        );
    }

    private async setSetting(
        guildLinkId: string,
        column: 'adminChannelId' | 'approvedPlanId',
        value: string | null,
        now: Date
    ): Promise<void> {
        await this.loadSettings(guildLinkId);
        await this.db.query(
            `UPDATE ${TABLES.settings} SET "${column}" = $2, "updatedAt" = $3 WHERE "guildLinkId" = $1`,
            { bind: [guildLinkId, value, now] }
        );
    }

    setAdminChannel(guildLinkId: string, channelId: string | null, now: Date) {
        return this.setSetting(guildLinkId, 'adminChannelId', channelId, now);
    }

    setApprovedPlan(guildLinkId: string, planId: string | null, now: Date) {
        return this.setSetting(guildLinkId, 'approvedPlanId', planId, now);
    }

    setRowState(rowId: string, state: ObjectState, now: Date): Promise<void> {
        return this.objectMap.setRowState(rowId, state, now);
    }

    async getPlan(planId: string): Promise<Plan | null> {
        const rows = await this.db.query<Row>(
            `SELECT id, "guildLinkId", direction, status, ops, "abortReason" FROM ${TABLES.plans} WHERE id = $1`,
            { bind: [planId], type: QueryTypes.SELECT }
        );
        return rows.length === 0 ? null : parsePlan(rows[0]);
    }

    async lastPlan(guildLinkId: string): Promise<Plan | null> {
        const rows = await this.db.query<Row>(
            `SELECT id, "guildLinkId", direction, status, ops, "abortReason" FROM ${TABLES.plans}
             WHERE "guildLinkId" = $1 ORDER BY "createdAt" DESC LIMIT 1`,
            { bind: [guildLinkId], type: QueryTypes.SELECT }
        );
        return rows.length === 0 ? null : parsePlan(rows[0]);
    }

    async loadStatusMessage(
        guildLinkId: string
    ): Promise<StatusMessageRef | null> {
        const rows = await this.db.query<Row>(
            `SELECT "statusChannelId", "statusMessageId" FROM ${TABLES.settings} WHERE "guildLinkId" = $1`,
            { bind: [guildLinkId], type: QueryTypes.SELECT }
        );
        return rows.length === 0 ? null : parseStatusMessage(rows[0]);
    }

    async saveStatusMessage(
        guildLinkId: string,
        ref: StatusMessageRef | null
    ): Promise<void> {
        await this.loadSettings(guildLinkId);
        // Not a setting an admin changed, so "updatedAt" stays as it is.
        await this.db.query(
            `UPDATE ${TABLES.settings} SET "statusChannelId" = $2, "statusMessageId" = $3 WHERE "guildLinkId" = $1`,
            {
                bind: [
                    guildLinkId,
                    ref?.channelId ?? null,
                    ref?.messageId ?? null,
                ],
            }
        );
    }

    countMapped(guildLinkId: string): Promise<MappedCounts> {
        return this.objectMap.countMapped(guildLinkId);
    }

    async hasFluxerThreadMapping(id: string) {
        const rows = await this.db.query(
            `SELECT 1 FROM ${TABLES.objectMap} WHERE kind='thread' AND "fluxerId"=$1 LIMIT 1`,
            { bind: [id], type: QueryTypes.SELECT }
        );
        return rows.length > 0;
    }

    findThreadPair(side: SnapshotSide, threadId: string) {
        return this.threadMessages.findThreadPair(side, threadId);
    }

    saveThreadMessage(message: ThreadMessage, now: Date): Promise<void> {
        return this.threadStore.saveThreadMessage(message, now);
    }

    findThreadMessage(
        side: SnapshotSide,
        messageId: string
    ): Promise<ThreadMessage | null> {
        return this.threadMessages.findThreadMessage(side, messageId);
    }

    deleteThreadMessage(side: SnapshotSide, messageId: string): Promise<void> {
        return this.threadStore.deleteThreadMessage(side, messageId);
    }

    /** Snowflakes compare as numbers: left-padded to 20 digits, as text. */
    historyCovers(
        discordThreadId: string,
        discordMessageId: string
    ): Promise<boolean> {
        return this.threadStore.historyCovers(
            discordThreadId,
            discordMessageId
        );
    }

    async forgetCopiedThread(
        guildLinkId: string,
        thread: CopiedThread,
        audit: ThreadResetAudit,
        now: Date
    ): Promise<ThreadResetCleared> {
        const input = threadInput(guildLinkId, thread, audit.runId, now);
        return this.db.transaction(async (transaction) => {
            const counts = await this.runForget(
                input,
                FORGET_THREAD,
                transaction
            );
            await this.auditReset(input, audit.gone, counts, transaction);
            return counts;
        });
    }

    private async clearHistorySkips(
        input: ForgetInput,
        transaction: Transaction
    ) {
        await this.db.query(
            `DELETE FROM ${TABLES.historySkips} s USING ${TABLES.historyJobs} j
             WHERE s."jobId"=j.id AND j."guildLinkId"=$1 AND j.kind=$2 AND j."discordId"=$3`,
            { bind: [input.linkId, input.kind, input.discordId], transaction }
        );
    }

    /** Runs forget statements in order and returns what each cleared. */
    private async runForget(
        input: ForgetInput,
        steps: readonly ForgetKey[],
        transaction: Transaction
    ): Promise<Record<ForgetKey, number>> {
        const counts = noneCleared();
        for (const key of steps) {
            const statement = FORGET[key];
            counts[key] = await this.runCounted(
                statement.sql,
                statement.bind(input),
                transaction
            );
            if (key === 'historyJobs' && counts[key] > 0)
                await this.clearHistorySkips(input, transaction);
        }
        return counts;
    }

    async restoreCopy(
        guildLinkId: string,
        target: RestoreTarget,
        runId: string,
        now: Date
    ): Promise<RestoreCleared> {
        const input: ForgetInput = {
            linkId: guildLinkId,
            kind: target.kind,
            rowId: target.rowId,
            discordId: target.discordId,
            fluxerId: target.fluxerId,
            runId,
            now,
        };
        const [first, ...rest] = forgetSteps(target.kind);
        return this.db.transaction(async (transaction) => {
            const own = await this.runForget(input, [first], transaction);
            if (own.mapRows === 0) return { ...noneCleared(), threads: 0 };
            const cleanup = await this.runForget(input, rest, transaction);
            const children = await this.forgetChildren(
                input,
                target.kind === 'channel' ? target.threads : [],
                transaction
            );
            const result: RestoreCleared = {
                ...sumCleared([own, cleanup, children.counts]),
                threads: children.threads,
            };
            await this.auditRestore(input, result, transaction);
            return result;
        });
    }

    /** Forgets the thread copies of a restored channel, in its transaction. */
    private async forgetChildren(
        input: ForgetInput,
        threads: readonly CopiedThread[],
        transaction: Transaction
    ): Promise<{ counts: Record<ForgetKey, number>; threads: number }> {
        const [first, ...rest] = FORGET_THREAD;
        const parts: Record<ForgetKey, number>[] = [];
        for (const thread of threads.slice(0, MAX_MAP_ROWS)) {
            const child = threadInput(
                input.linkId,
                thread,
                input.runId,
                input.now
            );
            const row = await this.runForget(child, [first], transaction);
            // A thread row that changed meanwhile is left as it is.
            if (row.mapRows === 0) continue;
            const cleanup = await this.runForget(child, rest, transaction);
            parts.push(sumCleared([row, cleanup]));
        }
        return { counts: sumCleared(parts), threads: parts.length };
    }

    /** The audit row of a restore, in its transaction. */
    private async auditRestore(
        input: ForgetInput,
        cleared: RestoreCleared,
        transaction: Transaction
    ): Promise<void> {
        await this.db.query(
            `INSERT INTO ${TABLES.auditLog} ("planId", "guildLinkId", op, kind, "sourceId", "destId", before, after, result, at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, 'ok', $9)`,
            {
                bind: [
                    input.runId,
                    input.linkId,
                    RESTORE_OP,
                    input.kind,
                    input.discordId,
                    input.fluxerId,
                    JSON.stringify({ fluxerId: input.fluxerId }),
                    JSON.stringify({ fluxerId: null, cleared }),
                    input.now,
                ],
                transaction,
            }
        );
    }

    async restoresSince(guildLinkId: string, since: Date): Promise<number> {
        const [row] = await this.db.query<{ count: string }>(
            `SELECT count(*) AS count FROM ${TABLES.auditLog}
             WHERE "guildLinkId" = $1 AND op = $2 AND result = 'ok' AND at >= $3`,
            {
                bind: [guildLinkId, RESTORE_OP, since],
                type: QueryTypes.SELECT,
            }
        );
        const count = Number(row?.count);
        if (!Number.isInteger(count))
            throw new StoreDataError('restore count is not a number');
        return count;
    }

    async saveDestMissing(
        updates: readonly DestMissingUpdate[],
        now: Date
    ): Promise<void> {
        if (updates.length === 0) return;
        await this.db.transaction(async (transaction) => {
            for (const update of updates) {
                await this.db.query(
                    `UPDATE ${TABLES.objectMap} SET "destMissingCount" = $2, "destMissingSince" = $3, "updatedAt" = $4 WHERE id = $1`,
                    {
                        bind: [
                            update.rowId,
                            update.destMissingCount,
                            update.destMissingSince,
                            now,
                        ],
                        transaction,
                    }
                );
            }
        });
    }

    /** Runs one write statement and returns the rows it touched. */
    private async runCounted(
        sql: string,
        bind: unknown[],
        transaction: Transaction
    ): Promise<number> {
        const [, meta] = await this.db.query(sql, { bind, transaction });
        return touchedRows(meta);
    }

    /** The audit row of a thread reset's delete, in its transaction. */
    private async auditReset(
        input: ForgetInput,
        gone: boolean,
        cleared: ThreadResetCleared,
        transaction: Transaction
    ): Promise<void> {
        await this.db.query(
            `INSERT INTO ${TABLES.auditLog} ("planId", "guildLinkId", op, kind, "sourceId", "destId", before, after, result, at)
             VALUES ($1, $2, $3, 'thread', $4, $5, NULL, $6::jsonb, 'ok', $7)`,
            {
                bind: [
                    input.runId,
                    input.linkId,
                    THREAD_RESET_OP,
                    input.discordId,
                    input.fluxerId,
                    JSON.stringify({ gone, cleared }),
                    input.now,
                ],
                transaction,
            }
        );
    }
}

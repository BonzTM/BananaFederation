import { randomUUID } from 'node:crypto';
import { QueryTypes, type Sequelize } from 'sequelize';
import {
    TABLES,
    OBJECT_KINDS,
    OBJECT_STATES,
    type ObjectKind,
    type ObjectState,
} from '../db/schema';
import {
    StoreDataError,
    type Row,
    oneOf,
    int,
    optionalId,
} from '../db/storeData';
import type { JsonValue, MapRow } from './ops';

export type AppliedFields = Readonly<Record<string, JsonValue>>;

/** Active object map rows, by kind. A kind with no rows is absent. */
export type MappedCounts = Readonly<Partial<Record<ObjectKind, number>>>;

/** A new `addon_object_map` row. */
export interface NewMapping {
    readonly guildLinkId: string;
    readonly kind: ObjectKind;
    /** Null on the source side for an object with no source (archive category). */
    readonly discordId: string | null;
    readonly fluxerId: string | null;
    /** False for an object that existed before, such as @everyone. */
    readonly createdBySync: boolean;
    readonly appliedFields: AppliedFields;
}

function optionalDate(value: unknown, field: string): Date | null {
    if (value === null) return null;
    if (!(value instanceof Date)) {
        throw new StoreDataError(`${field} is not a date`);
    }
    return value;
}

/** Parses an `addon_object_map` row. */
export function parseMapRow(row: Row): MapRow {
    if (typeof row.id !== 'string' || typeof row.createdBySync !== 'boolean') {
        throw new StoreDataError('object map row is malformed');
    }
    return {
        id: row.id,
        kind: oneOf(OBJECT_KINDS, row.kind, 'kind'),
        discordId: optionalId(row.discordId, 'discordId'),
        fluxerId: optionalId(row.fluxerId, 'fluxerId'),
        state: oneOf(OBJECT_STATES, row.state, 'state'),
        createdBySync: row.createdBySync,
        missingSince: optionalDate(row.missingSince, 'missingSince'),
        missingCount: int(row.missingCount, 'missingCount'),
        destMissingSince: optionalDate(
            row.destMissingSince,
            'destMissingSince'
        ),
        destMissingCount: int(row.destMissingCount, 'destMissingCount'),
        appliedFields: parseApplied(row.appliedFields),
    };
}

/** `appliedFields` is NULL or a JSON object. Only the bridge writes it. */
function parseApplied(value: unknown): AppliedFields | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new StoreDataError('appliedFields is not an object');
    }
    return value as AppliedFields;
}

/**
 * Upper bound on map rows per guild link: roles, channels, expressions and
 * every synced thread and forum post, which is where most rows come from.
 */
export const MAX_MAP_ROWS = 100_000;

/**
 * The object map is over MAX_MAP_ROWS. Only that link's cycle stops: it is
 * a size limit, not corrupt data, so the add-ons stay in their mode.
 */
export class MapTooLargeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MapTooLargeError';
    }
}

/** Map row counts by kind, from `SELECT kind, count(*)` rows. */
export function parseMappedCounts(rows: readonly Row[]): MappedCounts {
    const counts: Partial<Record<ObjectKind, number>> = {};
    for (const row of rows.slice(0, OBJECT_KINDS.length)) {
        const kind = oneOf(OBJECT_KINDS, row.kind, 'kind');
        // count() is bigint, which pg returns as text.
        const count = Number(row.count);
        if (!Number.isSafeInteger(count) || count < 0) {
            throw new StoreDataError('map row count is not a count');
        }
        counts[kind] = count;
    }
    return counts;
}

export class PostgresObjectMap {
    constructor(private readonly db: Sequelize) {
        if (db.getDialect() !== 'postgres') {
            throw new StoreDataError('guild-sync needs Postgres');
        }
    }

    async loadObjectMap(guildLinkId: string): Promise<MapRow[]> {
        const rows = await this.db.query<Row>(
            `SELECT id, kind, "discordId", "fluxerId", state, "createdBySync", "missingSince", "missingCount",
                    "destMissingSince", "destMissingCount", "appliedFields"
             FROM ${TABLES.objectMap} WHERE "guildLinkId" = $1 ORDER BY id LIMIT $2`,
            { bind: [guildLinkId, MAX_MAP_ROWS + 1], type: QueryTypes.SELECT }
        );
        if (rows.length > MAX_MAP_ROWS) {
            throw new MapTooLargeError(
                `object map has over ${MAX_MAP_ROWS} rows`
            );
        }
        return rows.map(parseMapRow);
    }

    async insertMapping(mapping: NewMapping, now: Date): Promise<MapRow> {
        const id = randomUUID();
        await this.db.query(
            `INSERT INTO ${TABLES.objectMap} (id, "guildLinkId", kind, "discordId", "fluxerId", state, "createdBySync", "appliedFields", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, 'active', $6, $7::jsonb, $8, $8)`,
            {
                bind: [
                    id,
                    mapping.guildLinkId,
                    mapping.kind,
                    mapping.discordId,
                    mapping.fluxerId,
                    mapping.createdBySync,
                    JSON.stringify(mapping.appliedFields),
                    now,
                ],
            }
        );
        return {
            id,
            kind: mapping.kind,
            discordId: mapping.discordId,
            fluxerId: mapping.fluxerId,
            state: 'active',
            createdBySync: mapping.createdBySync,
            missingSince: null,
            missingCount: 0,
            destMissingCount: 0,
            destMissingSince: null,
            appliedFields: mapping.appliedFields,
        };
    }

    async saveApplied(
        rowId: string,
        fields: AppliedFields,
        now: Date
    ): Promise<void> {
        await this.db.query(
            `UPDATE ${TABLES.objectMap} SET "appliedFields" = $2::jsonb, "updatedAt" = $3 WHERE id = $1`,
            { bind: [rowId, JSON.stringify(fields), now] }
        );
    }

    async setRowState(
        rowId: string,
        state: ObjectState,
        now: Date
    ): Promise<void> {
        await this.db.query(
            `UPDATE ${TABLES.objectMap} SET state = $2, "updatedAt" = $3 WHERE id = $1`,
            { bind: [rowId, state, now] }
        );
    }

    async countMapped(guildLinkId: string): Promise<MappedCounts> {
        const rows = await this.db.query<Row>(
            `SELECT kind, count(*) AS count FROM ${TABLES.objectMap}
             WHERE "guildLinkId" = $1 AND state = 'active' GROUP BY kind`,
            { bind: [guildLinkId], type: QueryTypes.SELECT }
        );
        return parseMappedCounts(rows);
    }
}

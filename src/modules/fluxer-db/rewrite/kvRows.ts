import { PRIMARY_KEYS } from '../contract';
export { PRIMARY_KEYS } from '../contract';
import type { KvRow } from './plan';

/**
 * Generic re-keying of fluxer_kv rows. Each key part is
 * JSON.stringify(encodeValue(value)), joined with U+001F
 * (PostgresKvQueryExecutor.ts:105,281-287). row_data keeps typed values as
 * {"__fluxer_type": t, "value": v} (jsonb reorders those keys), so a key
 * part is rebuilt from the row's own value. The caller checks the rebuilt
 * old key against the stored one before trusting a column list.
 */

const SEPARATOR = '\u001f';

export interface StoredRow {
    readonly table_name: string;
    readonly partition_key: string;
    readonly row_key: string;
    readonly row_data: Record<string, unknown>;
    readonly sort_id: string | null;
}

export class KeyMismatchError extends Error {
    constructor(table: string, rowKey: string) {
        super(
            `Rebuilt key does not match the stored key in ${table}: ${rowKey}`
        );
        this.name = 'KeyMismatchError';
    }
}

/** One key part, exactly as Fluxer writes it. */
export function encodePart(value: unknown): string {
    if (
        typeof value === 'object' &&
        value !== null &&
        '__fluxer_type' in value
    ) {
        const typed = value as { __fluxer_type: unknown; value: unknown };
        return JSON.stringify({
            __fluxer_type: typed.__fluxer_type,
            value: typed.value,
        });
    }
    return JSON.stringify(value ?? null);
}

/** A row key from row_data and the table's primary key columns. */
export function keyFrom(
    data: Record<string, unknown>,
    columns: readonly string[]
): string {
    if (columns.length === 0)
        throw new Error('A key needs at least one column');
    return columns.map((c) => encodePart(data[c])).join(SEPARATOR);
}

/**
 * The row with new data, keyed from it. The partition key keeps as many
 * leading parts as the stored one has. Throws when the stored key is not
 * what `columns` rebuild, so a wrong column list never writes.
 */
export function rekey(
    row: StoredRow,
    data: Record<string, unknown>,
    columns: readonly string[],
    sortId: string | null = row.sort_id
): KvRow {
    if (keyFrom(row.row_data, columns) !== row.row_key) {
        throw new KeyMismatchError(row.table_name, row.row_key);
    }
    const rowKey = keyFrom(data, columns);
    const parts = row.partition_key.split(SEPARATOR).length;
    return {
        tableName: row.table_name,
        partitionKey: rowKey.split(SEPARATOR).slice(0, parts).join(SEPARATOR),
        rowKey,
        rowData: data,
        sortId,
    };
}

export function primaryKey(table: string): readonly string[] {
    // Thread moves select matching settings rows and fail here during re-keying.
    // Dry runs count the thread as skipped. Apply aborts the run and leaves
    // previously processed threads committed.
    if (table === 'user_guild_settings')
        throw new Error(`No primary key known for ${table}`);
    const keys: Readonly<Record<string, readonly string[]>> = PRIMARY_KEYS;
    const columns = keys[table];
    if (!columns) throw new Error(`No primary key known for ${table}`);
    return columns;
}

/** The bigint string a row_data field holds, or null. */
export function idOf(value: unknown): string | null {
    const v = (value as { value?: unknown } | null)?.value;
    return typeof v === 'string' ? v : null;
}

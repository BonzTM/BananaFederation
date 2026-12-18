import { bucketOf } from '../keys';
import { lowerCreatedBucket } from './channelState';
import { BridgeSource } from './sources';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { FluxerSide } from './job';
const KEYS_PER_READ = 5_000;

export function transactionAdapter(db: Sequelize) {
    return (t: Transaction) => ({
        rows: <T extends object>(sql: string, bind: readonly unknown[]) =>
            db.query<T>(sql, {
                bind: [...bind],
                type: QueryTypes.SELECT,
                transaction: t,
            }),
        run: async (sql: string, bind: readonly unknown[]) => {
            await db.query(sql, { bind: [...bind], transaction: t });
        },
    });
}

export function fluxerSide(db: Sequelize): FluxerSide {
    const tx = transactionAdapter(db);
    return {
        threadIds: async () => {
            const rows = await db.query<{ id: string }>(
                `SELECT row_data->'thread_id'->>'value' AS id FROM fluxer_kv
                 WHERE table_name = 'thread_state'`,
                { type: QueryTypes.SELECT }
            );
            return new Set(rows.map((r) => r.id));
        },
        messageRows: async (keys) => {
            const out = new Map<string, Record<string, unknown>>();
            for (let i = 0; i < keys.length; i += KEYS_PER_READ) {
                const rows = await db.query<{
                    row_key: string;
                    row_data: Record<string, unknown>;
                }>(
                    `SELECT row_key, row_data FROM fluxer_kv
                     WHERE table_name = 'messages' AND row_key = ANY($1::text[])`,
                    {
                        bind: [keys.slice(i, i + KEYS_PER_READ)],
                        type: QueryTypes.SELECT,
                    }
                );
                for (const row of rows) out.set(row.row_key, row.row_data);
            }
            return out;
        },
        transaction: (work) => db.transaction((t) => work(tx(t))),
    };
}

/**
 * Fluxer resets created_bucket on every new message, and its search
 * rebuild never scans below it (docs/design/history-rewrite.md). This sets
 * it back to each channel's oldest rewritten copy.
 */
export async function lowerBuckets(bridgeDb: Sequelize, fluxerDb: Sequelize) {
    const oldest = await new BridgeSource(bridgeDb).oldestNative();
    const side = fluxerSide(fluxerDb);
    await side.transaction(async (tx) => {
        for (const [channelId, messageId] of oldest) {
            await lowerCreatedBucket(tx, channelId, bucketOf(messageId));
        }
    });
    return oldest.size;
}

/**
 * The one-time rewrite of history copies (docs/design/history-rewrite.md).
 *
 *   node dist/tools/historyRewrite.js            # dry run: plans, writes nothing
 *   node dist/tools/historyRewrite.js --apply    # writes; BananaFederation and Fluxer must be stopped
 *   node dist/tools/historyRewrite.js --buckets --apply  # lowers created_bucket again, before a search rebuild
 *   node dist/tools/historyRewrite.js --threads [--apply]  # moves guild-sync threads to their Discord IDs
 *   node dist/tools/historyRewrite.js --thread-files      # prints the file copies the thread move needs, as JSON lines
 *
 * BananaFederation's database: BF_DB_HOST, BF_DB_PORT, BF_DB_NAME, BF_DB_USER and
 * BF_DB_PASS (or BF_DB_PASS_FILE). Fluxer's database: BF_FLUXER_DB_HOST,
 * _PORT, _NAME, _USER and _PASS (or _PASS_FILE), as the owner of fluxer_kv.
 * BF_FLUXER_APP_ID is the Fluxer bot's user ID, for its reactions.
 * The report holds counts only: no message text.
 */
import { readFileSync } from 'node:fs';
import { QueryTypes, Sequelize, type Transaction } from 'sequelize';
import { bucketOf, snowflake } from '../modules/fluxer-db';
import { checkFluxerLayout, parseRewrite } from '../modules/fluxer-db';
import { lowerCreatedBucket } from '../modules/fluxer-db';
import { RewriteJob, type FluxerSide } from '../modules/fluxer-db';
import { BridgeSource, otherSessions } from '../modules/fluxer-db';
import { BridgeThreads, ThreadJob, threadFluxer } from '../modules/fluxer-db';

const STATEMENT_TIMEOUT_MS = 300_000;
const KEYS_PER_READ = 5_000;

function env(name: string, fallback?: string): string {
    const file = process.env[`${name}_FILE`];
    const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
    const out = value ?? fallback;
    if (out === undefined || out === '') throw new Error(`${name} is not set`);
    return out;
}

function connect(prefix: string, name: string): Sequelize {
    return new Sequelize(
        env(`${prefix}_NAME`),
        env(`${prefix}_USER`),
        env(`${prefix}_PASS`),
        {
            host: env(`${prefix}_HOST`),
            port: Number(env(`${prefix}_PORT`, '5432')),
            dialect: 'postgres',
            logging: false,
            pool: { max: 2, min: 0, acquire: 30_000, idle: 10_000 },
            dialectOptions: {
                statement_timeout: STATEMENT_TIMEOUT_MS,
                connectionTimeoutMillis: 30000,
                options: '-c search_path=pg_catalog,public,pg_temp',
                application_name: name,
            },
        }
    );
}

function fluxerSide(db: Sequelize): FluxerSide {
    const tx = (t: Transaction) => ({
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
async function lowerBuckets(bridgeDb: Sequelize, fluxerDb: Sequelize) {
    const oldest = await new BridgeSource(bridgeDb).oldestNative();
    const side = fluxerSide(fluxerDb);
    await side.transaction(async (tx) => {
        for (const [channelId, messageId] of oldest) {
            await lowerCreatedBucket(tx, channelId, bucketOf(messageId));
        }
    });
    console.log(JSON.stringify({ mode: 'buckets', channels: oldest.size }));
}

/** The thread move, its dry run, or the list of files it needs copied. */
async function threads(apply: boolean, filesOnly: boolean): Promise<void> {
    const botUserId = env('BF_FLUXER_APP_ID');
    snowflake(botUserId);
    const bridgeDb = connect('BF_DB', 'bananafederation-history-rewrite');
    const fluxerDb = connect(
        'BF_FLUXER_DB',
        'bananafederation-history-rewrite'
    );
    try {
        await checkFluxerLayout(fluxerDb);
        if (apply) await requireStopped(bridgeDb, fluxerDb);
        const job = new ThreadJob({
            bridge: new BridgeThreads(bridgeDb),
            fluxer: threadFluxer(fluxerDb, (t) => ({
                rows: <T extends object>(
                    sql: string,
                    bind: readonly unknown[]
                ) =>
                    fluxerDb.query<T>(sql, {
                        bind: [...bind],
                        type: QueryTypes.SELECT,
                        transaction: t,
                    }),
                run: async (sql: string, bind: readonly unknown[]) => {
                    await fluxerDb.query(sql, {
                        bind: [...bind],
                        transaction: t,
                    });
                },
            })),
            botUserId,
            apply: apply && !filesOnly,
            log: (line) => {
                if (!filesOnly) console.log(line);
            },
            now: () => new Date(),
        });
        const report = await job.run();
        if (filesOnly) {
            for (const move of job.fileMoves) console.log(JSON.stringify(move));
            return;
        }
        const { oldThreadIds, ...counts } = report;
        console.log(
            JSON.stringify(
                {
                    mode: apply ? 'threads-apply' : 'threads-dry-run',
                    ...counts,
                    movedThreadIds: oldThreadIds.length,
                },
                null,
                2
            )
        );
        if (apply) console.error(`OLD_THREAD_IDS ${oldThreadIds.join(',')}`);
    } finally {
        await Promise.all([bridgeDb.close(), fluxerDb.close()]);
    }
}

async function requireStopped(
    bridgeDb: Sequelize,
    fluxerDb: Sequelize
): Promise<void> {
    const busy = [
        ...(await otherSessions(bridgeDb)).map((a) => `bananafederation:${a}`),
        ...(await otherSessions(fluxerDb)).map((a) => `fluxer:${a}`),
    ];
    if (busy.length > 0) {
        throw new Error(
            `Stop BananaFederation and Fluxer first. Open sessions: ${busy.join(', ')}`
        );
    }
}

async function main(): Promise<void> {
    const { apply, mode } = parseRewrite(process.argv.slice(2));
    if (mode === '--threads' || mode === '--thread-files') {
        await threads(apply, mode === '--thread-files');
        return;
    }
    const bridgeDb = connect('BF_DB', 'bananafederation-history-rewrite');
    const fluxerDb = connect(
        'BF_FLUXER_DB',
        'bananafederation-history-rewrite'
    );
    try {
        await checkFluxerLayout(fluxerDb);
        if (apply) await requireStopped(bridgeDb, fluxerDb);
        if (mode === '--buckets') {
            await lowerBuckets(bridgeDb, fluxerDb);
            return;
        }
        const botUserId = env('BF_FLUXER_APP_ID');
        snowflake(botUserId);
        const job = new RewriteJob({
            bridge: new BridgeSource(bridgeDb),
            fluxer: fluxerSide(fluxerDb),
            botUserId,
            apply,
            log: (line) => console.log(line),
            now: () => new Date(),
        });
        const report = await job.run();
        console.log(
            JSON.stringify(
                { mode: apply ? 'apply' : 'dry-run', ...report },
                null,
                2
            )
        );
    } finally {
        await Promise.all([bridgeDb.close(), fluxerDb.close()]);
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});

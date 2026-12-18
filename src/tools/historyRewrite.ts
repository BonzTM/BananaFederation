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
 * _PORT, _NAME, _USER and _PASS (or _PASS_FILE), as the Fluxer database owner.
 * BF_FLUXER_APP_ID is the Fluxer bot's user ID, for its reactions.
 * The report holds counts only: no message text.
 */
import { environment } from '../core/config/source';
import { rewriteSettings } from '../core/config/config';
import { readFileSync } from 'node:fs';
import { Sequelize } from 'sequelize';
import { lowerBuckets, snowflake } from '../modules/fluxer-db';
import { checkFluxerLayout, parseRewrite } from '../modules/fluxer-db';
import {
    RewriteJob,
    fluxerSide,
    transactionAdapter,
} from '../modules/fluxer-db';
import { BridgeSource, otherSessions } from '../modules/fluxer-db';
import { BridgeThreads, ThreadJob, threadFluxer } from '../modules/fluxer-db';

const STATEMENT_TIMEOUT_MS = 300_000;

type RewriteSettings = ReturnType<typeof rewriteSettings>;
function connect(
    db: ReturnType<RewriteSettings['bridge']>,
    fresh = false
): Sequelize {
    return new Sequelize(db.database, db.user, db.password, {
        host: db.host,
        port: db.port,
        dialect: 'postgres',
        logging: false,
        // Skip Sequelize's separate version probe for the one-shot PostgreSQL 16 read.
        ...(fresh ? { databaseVersion: '16.0.0', retry: { max: 0 } } : {}),
        pool: { max: 2, min: 0, acquire: 30_000, idle: 10_000 },
        dialectOptions: {
            statement_timeout: STATEMENT_TIMEOUT_MS,
            connectionTimeoutMillis: 30000,
            options: '-c search_path=pg_catalog,public,pg_temp',
            application_name: 'bananafederation-history-rewrite',
        },
    });
}

/** The thread move, its dry run, or the list of files it needs copied. */
async function threads(
    config: RewriteSettings,
    options: ReturnType<typeof parseRewrite>
): Promise<void> {
    const { apply, mode } = options;
    const filesOnly = mode === '--thread-files';
    const botUserId = config.botUserId();
    snowflake(botUserId);
    const settings = { bridge: config.bridge(), fluxer: config.fluxer() };
    const bridgeDb = connect(settings.bridge);
    const fluxerDb = connect(settings.fluxer);
    try {
        const warning = await checkFluxerLayout(fluxerDb, options);
        if (warning) console.error(warning);
        if (apply) await requireStopped(bridgeDb, fluxerDb);
        const job = new ThreadJob({
            bridge: new BridgeThreads(bridgeDb),
            fresh: (side) => connect(settings[side], true),
            fluxer: threadFluxer(fluxerDb, transactionAdapter(fluxerDb)),
            botUserId,
            apply: apply && !filesOnly,
            log: (line) => {
                if (!filesOnly) console.log(line);
            },
            now: () => new Date(),
        });
        const report = await job.run();
        if (job.exitCode) process.exitCode = job.exitCode;
        if (report.stopped && filesOnly)
            throw new Error(
                'Database connection failure. File listing incomplete.'
            );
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
        if (apply) {
            console.error(`OLD_THREAD_IDS ${oldThreadIds.join(',')}`);
        }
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
    if (process.argv.length === 3 && process.argv[2] === '--help') {
        console.log(
            'Usage: historyRewrite.js [--threads [--apply] | --thread-files | --buckets --apply | --apply]'
        );
        console.log(
            'Stop both services before applying. --threads moves channel overrides with each thread. Apply continues after data errors. Connection failures stop the run. Failures exit 1 after the summary.'
        );
        return;
    }
    const options = parseRewrite(process.argv.slice(2));
    const { apply, mode } = options;
    const config = rewriteSettings(environment(), (path) =>
        readFileSync(path, 'utf8')
    );
    if (mode === '--threads' || mode === '--thread-files') {
        await threads(config, options);
        return;
    }
    const bridgeDb = connect(config.bridge());
    const fluxerDb = connect(config.fluxer());
    try {
        const warning = await checkFluxerLayout(fluxerDb, options);
        if (warning) console.error(warning);
        if (apply) await requireStopped(bridgeDb, fluxerDb);
        if (mode === '--buckets') {
            const channels = await lowerBuckets(bridgeDb, fluxerDb);
            console.log(JSON.stringify({ mode: 'buckets', channels }));
            return;
        }
        const botUserId = config.botUserId();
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

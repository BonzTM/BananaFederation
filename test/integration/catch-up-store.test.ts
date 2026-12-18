import { openReviewDatabase } from '../../src/tools/reviewDatabase';
import {
    migrationPreflight,
    reviewPage,
} from '../../src/modules/relay/queueReview';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Sequelize } from 'sequelize';
import {
    MODULE_MIGRATION_NAMES,
    runModuleMigrations,
} from '../../src/core/db/moduleMigrator';
import { TABLES } from '../../src/core/db/schema';
import {
    deleteCandidates,
    SqlCatchUpStore,
} from '../../src/modules/relay/catchUp/store';
import { createRecordingLogger } from '../support/fakes';
import { idAt, NOW } from '../modules/relay/catch-up-fakes';
import {
    CHANNEL_LINK,
    GUILD_LINK,
    prepareRelay,
    relayCases,
} from '../modules/relay/catch-up-store-cases';

/**
 * Catch-up's reads on a real Postgres (BF_TEST_POSTGRES_URL), in its own
 * database: the relay's tables, then the history add-on's.
 */
const url = process.env.BF_TEST_POSTGRES_URL;
const DATABASE = 'bananafederation_test_catch_up';

function databaseUrl(base: string, name: string): string {
    const parsed = new URL(base);
    parsed.pathname = `/${name}`;
    return parsed.toString();
}

const HISTORY_DISCORD = idAt(NOW - 200 * 3_600_000);
const HISTORY_FLUXER = idAt(NOW - 200 * 3_600_000, 3);

async function seedHistory(db: Sequelize): Promise<void> {
    const jobId = randomUUID();
    await db.query(
        `INSERT INTO ${TABLES.historyJobs} (id, "guildLinkId", kind, "discordId", status, "createdAt", "updatedAt")
         VALUES ($1, $2, 'channel', 'dc-1', 'done', now(), now())`,
        { bind: [jobId, GUILD_LINK] }
    );
    await db.query(
        `INSERT INTO ${TABLES.historyMessages} ("discordMessageId", "jobId", "discordAuthorId", "fluxerMessageId", "fluxerTargetId", "inThread", "webhookId", "createdAt")
         VALUES ('5', $1, 'a', '6', 'fc-1', false, 'w', now()),
                ($2, $1, 'a', $3, 'fc-1', false, 'w', now()),
                ('7', $1, 'a', NULL, 'fc-1', false, 'w', now())`,
        { bind: [jobId, HISTORY_DISCORD, HISTORY_FLUXER] }
    );
}

describe('SqlCatchUpStore on Postgres', { skip: !url }, () => {
    let db: Sequelize;

    before(async () => {
        const admin = new Sequelize(url ?? '', { logging: false });
        await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
        await admin.query(`CREATE DATABASE ${DATABASE}`);
        await admin.close();
        db = new Sequelize(databaseUrl(url ?? '', DATABASE), {
            logging: false,
        });
        await prepareRelay(db);
        await runModuleMigrations(db, createRecordingLogger());
        await seedHistory(db);
    });

    after(() => db.close());
    it('selects only linked or queued bulk delete sources in the requested direction', async () => {
        const ids = ['9', '8', 'd-queued', 'missing'];
        assert.deepEqual(
            await deleteCandidates(db, 'discord', ids),
            new Set(['9', 'd-queued'])
        );
        assert.deepEqual(
            await deleteCandidates(db, 'fluxer', ids),
            new Set(['8'])
        );
    });

    it('reports the migrated add-on ledger and a unique queue', async () => {
        const result = await migrationPreflight(db);
        assert.equal(result.blocked, false);
        const latest =
            MODULE_MIGRATION_NAMES[MODULE_MIGRATION_NAMES.length - 1];
        assert.ok(latest);
        assert.ok(
            result.report
                .split('\n')
                .includes(`Add-ons (addon_migrations): ${latest}`),
            result.report
        );
    });

    relayCases(() => db);

    it('reads only the disposable database with a read-only PostgreSQL session', async () => {
        const parsed = new URL(url!);
        const reader = openReviewDatabase({
            BF_DB_DIALECT: 'postgres',
            BF_DB_HOST: parsed.hostname,
            BF_DB_PORT: parsed.port || '5432',
            BF_DB_NAME: DATABASE,
            BF_DB_USER: decodeURIComponent(parsed.username),
            BF_DB_PASS: decodeURIComponent(parsed.password) || 'fixture',
        });
        try {
            const [rows] = await reader.query(
                "SELECT current_setting('transaction_read_only') AS transaction_read_only"
            );
            assert.deepEqual(rows, [{ transaction_read_only: 'on' }]);
            assert.equal((await reviewPage(reader, null)).entries.length, 1);
        } finally {
            await reader.close();
        }
    });
    const link = {
        id: CHANNEL_LINK,
        discordChannelId: 'dc-1',
        fluxerChannelId: 'fc-1',
    };

    it('finds the newest history copy of each side', async () => {
        const store = new SqlCatchUpStore(db, () => true);
        assert.equal(
            await store.newestHistoryCopy(link, 'discord'),
            HISTORY_DISCORD
        );
        assert.equal(
            await store.newestHistoryCopy(link, 'fluxer'),
            HISTORY_FLUXER
        );
        const other = { ...link, discordChannelId: 'x', fluxerChannelId: 'y' };
        assert.equal(await store.newestHistoryCopy(other, 'discord'), null);
    });

    it('tells history originals and copies by either ID', async () => {
        const store = new SqlCatchUpStore(db, () => true);
        assert.equal(
            await store.isHistoryCopy('discord', HISTORY_DISCORD),
            true
        );
        assert.equal(await store.isHistoryCopy('fluxer', HISTORY_FLUXER), true);
        assert.equal(
            await store.isHistoryCopy('fluxer', HISTORY_DISCORD),
            false
        );
    });
});

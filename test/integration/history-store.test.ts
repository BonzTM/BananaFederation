import { recoveryCounts } from '../../src/core/health/recoveryCounts';
import { QueryTypes } from 'sequelize';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { DataTypes, Sequelize } from 'sequelize';
import { runModuleMigrations } from '../../src/core/db/moduleMigrator';
import { TABLES } from '../../src/core/db/schema';
import { PostgresHistoryStore } from '../../src/modules/history/store';
import { createRecordingLogger } from '../support/fakes';

/** History store queries added with migration 00007, on real Postgres. */
const url = process.env.BF_TEST_POSTGRES_URL;
const DATABASE = 'bananafederation_test_history_store';

function databaseUrl(base: string, name: string): string {
    const parsed = new URL(base);
    parsed.pathname = `/${name}`;
    return parsed.toString();
}

describe('PostgresHistoryStore readiness and retry', { skip: !url }, () => {
    let db: Sequelize;
    let linkId: string;

    const job = (discordId: string, status: string, extra = '') =>
        db.query(
            `INSERT INTO ${TABLES.historyJobs} (id, "guildLinkId", kind, "discordId", status, "createdAt", "updatedAt"${extra ? ', "archiveThreadId"' : ''})
             VALUES ($1, $2, 'channel', $3, $4, now(), now()${extra ? ', $5' : ''})`,
            {
                bind: extra
                    ? [randomUUID(), linkId, discordId, status, extra]
                    : [randomUUID(), linkId, discordId, status],
            }
        );

    before(async () => {
        const admin = new Sequelize(url ?? '', { logging: false });
        await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
        await admin.query(`CREATE DATABASE ${DATABASE}`);
        await admin.close();
        db = new Sequelize(databaseUrl(url ?? '', DATABASE), {
            logging: false,
        });
        await db.getQueryInterface().createTable('guild_links', {
            id: { type: DataTypes.UUID, primaryKey: true },
            createdAt: { type: DataTypes.DATE, allowNull: false },
        });
        await runModuleMigrations(db, createRecordingLogger());
        linkId = randomUUID();
        await db.query(
            `INSERT INTO guild_links (id, "createdAt") VALUES ($1, now())`,
            { bind: [linkId] }
        );
        await job('ready', 'ready');
        await job('done', 'done');
        await job('failed', 'failed');
        await job('importing', 'importing');
        await job('archived', 'importing', 'f-archive');
    });

    after(() => db.close());

    it('bridges completed and archive-mode channels, never failed ones', async () => {
        const store = new PostgresHistoryStore(db);
        const ready = await store.channelsReadyToBridge(linkId);
        assert.deepEqual([...ready].sort(), ['archived', 'done', 'ready']);
    });

    it('lists open jobs and key columns, and tells a waiting link', async () => {
        const store = new PostgresHistoryStore(db);
        const open = await store.listOpenJobs(linkId);
        assert.deepEqual(open.map((j) => j.discordId).sort(), [
            'archived',
            'importing',
            'ready',
        ]);
        const keys = await store.jobKeys(linkId);
        assert.equal(keys.length, 5);
        assert.deepEqual(Object.keys(keys[0] ?? {}).sort(), [
            'discordId',
            'fluxerId',
            'id',
            'kind',
        ]);
        // The ready channel waits for its bridge.
        assert.equal(await store.hasWaitingJob(linkId, new Date()), true);
        assert.equal(
            await store.hasWaitingJob(randomUUID(), new Date()),
            false
        );
    });

    it('lists past the old limit of 10,000 jobs and sums jobs in SQL', async () => {
        const store = new PostgresHistoryStore(db);
        const big = randomUUID();
        await db.query(
            `INSERT INTO guild_links (id, "createdAt") VALUES ($1, now())`,
            { bind: [big] }
        );
        await db.query(
            `INSERT INTO ${TABLES.historyJobs} (id, "guildLinkId", kind, "discordId", status, imported, skipped, "createdAt", "updatedAt")
             SELECT gen_random_uuid(), $1, 'thread', 't' || g, 'done', 2, 1, now(), now()
             FROM generate_series(1, 10001) AS g`,
            { bind: [big] }
        );
        assert.equal((await store.listJobs(big)).length, 10_001);
        assert.equal((await store.jobKeys(big)).length, 10_001);
        assert.deepEqual(await store.listOpenJobs(big), []);
        assert.deepEqual(await store.jobTotals(big), {
            jobs: 10_001,
            open: 0,
            imported: 20_002,
            skipped: 10_001,
            failed: 0,
            closed: 0,
        });
        assert.equal(await store.hasWaitingJob(big, new Date()), false);
    });

    it('knows its archive threads', async () => {
        const store = new PostgresHistoryStore(db);
        assert.equal(await store.isArchiveThread('f-archive'), true);
        assert.equal(await store.isArchiveThread('other'), false);
    });

    it('writes and reads where a skip streak began and what errors are about', async () => {
        const store = new PostgresHistoryStore(db);
        const [open] = (await store.listJobs(linkId)).filter(
            (j) => j.discordId === 'importing'
        );
        assert.ok(open);
        assert.equal(open.streakFromId, null);
        assert.equal(open.failingId, null);
        await store.updateJob(
            open.id,
            { streakFromId: '41', failingId: '42' },
            new Date()
        );
        const written = await store.getJob(open.id);
        assert.equal(written?.streakFromId, '41');
        assert.equal(written?.failingId, '42');
        await store.updateJob(
            open.id,
            { streakFromId: null, failingId: null },
            new Date()
        );
        const cleared = await store.getJob(open.id);
        assert.equal(cleared?.streakFromId, null);
        assert.equal(cleared?.failingId, null);
    });

    it('puts failed jobs back to work with a fresh skip streak and error counts', async () => {
        const store = new PostgresHistoryStore(db);
        await db.query(
            `UPDATE ${TABLES.historyJobs} SET "skipStreak" = 7, "streakFromId" = '5', "failingId" = '6' WHERE "discordId" = 'failed'`
        );
        assert.equal(await store.retryFailed(linkId, new Date()), 1);
        const [retried] = (await store.listJobs(linkId)).filter(
            (j) => j.discordId === 'failed'
        );
        assert.equal(retried?.skipStreak, 0);
        assert.equal(retried?.streakFromId, null);
        assert.equal(retried?.failingId, null);
        const ready = await store.channelsReadyToBridge(linkId);
        assert.equal(ready.has('failed'), false);
        assert.equal(await store.retryFailed(linkId, new Date()), 0);
    });
    it('closes a missing thread without leaving a failed health count', async () => {
        const store = new PostgresHistoryStore(db);
        const now = new Date();
        const before = await recoveryCounts(db);
        await store.ensureJob(linkId, 'thread', '123', '20', now);
        const thread = (await store.listJobs(linkId)).find(
            (j) => j.discordId === '123'
        )!;
        await store.updateJob(
            thread.id,
            {
                status: 'failed',
                fluxerId: '456',
                failingId: 'target',
                lastError: 'Unknown Channel',
            },
            now
        );
        assert.equal(
            (await recoveryCounts(db)).historyFailed,
            before.historyFailed + 1
        );
        await store.closeGoneThreads(linkId, ['123'], [], now);
        assert.equal((await store.getJob(thread.id))?.status, 'failed');
        await db.query(
            `INSERT INTO ${TABLES.objectMap} (id,"guildLinkId",kind,"discordId","fluxerId","createdBySync","createdAt","updatedAt")
            VALUES (gen_random_uuid(),$1,'thread','123','456',true,now(),now())`,
            { bind: [linkId] }
        );
        await store.closeGoneThreads(linkId, [], [], now);
        assert.equal((await store.getJob(thread.id))?.status, 'failed');
        await db.query(
            `UPDATE ${TABLES.objectMap} SET state='tombstoned' WHERE "guildLinkId"=$1 AND kind='thread'`,
            { bind: [linkId] }
        );
        await store.closeGoneThreads(linkId, [], [], now);
        assert.equal(
            (await recoveryCounts(db)).historyFailed,
            before.historyFailed
        );
        assert.equal((await store.jobTotals(linkId)).closed, 1);
        await db.query(
            'INSERT INTO addon_settings ("guildLinkId","updatedAt") VALUES ($1,now()) ON CONFLICT DO NOTHING',
            { bind: [linkId] }
        );
        assert.equal(await store.lastResult(linkId), null);
        await store.saveResult(linkId, 'done:1:0:0:1');
        assert.equal(
            await new PostgresHistoryStore(db).lastResult(linkId),
            'done:1:0:0:1'
        );
    });

    it('bounds skip records and rewinds only the latest streak', async () => {
        const store = new PostgresHistoryStore(db);
        const job = (await store.listJobs(linkId)).find(
            (j) => j.discordId === 'done'
        )!;
        const now = new Date();
        for (let i = 1; i <= 101; i++) {
            await store.updateJob(
                job.id,
                { skipped: i, checkpointId: String(i) },
                now,
                'HTTP 400'
            );
        }
        const messages = async () =>
            (
                await db.query<{ id: string }>(
                    'SELECT "discordMessageId" AS id FROM addon_history_skips WHERE "jobId"=$1 ORDER BY ordinal',
                    { bind: [job.id], type: QueryTypes.SELECT }
                )
            ).map((r) => r.id);
        await store.updateJob(job.id, { lastError: 'other' }, now);
        assert.equal((await messages()).length, 100);
        assert.equal((await messages())[0], '2');
        await store.updateJob(job.id, { skipped: 99, skipStreak: 0 }, now);
        assert.equal((await messages()).slice(-1)[0], '99');
    });
    for (const scenario of [
        'different error',
        'message fault',
        'channel',
        'no target',
        'parent gap',
        'unknown parent',
    ]) {
        it(`preserves a failed job with ${scenario}`, async () => {
            const store = new PostgresHistoryStore(db);
            const now = new Date();
            const kind = scenario === 'channel' ? 'channel' : 'thread';
            const parent = scenario === 'unknown parent' ? null : '20';
            await store.ensureJob(linkId, kind, scenario, parent, now);
            const found = (await store.listJobs(linkId)).find(
                (j) => j.discordId === scenario
            );
            assert.ok(found);
            await store.updateJob(
                found.id,
                {
                    status: 'failed',
                    fluxerId: scenario === 'no target' ? null : '456',
                    failingId: scenario === 'message fault' ? '123' : 'target',
                    lastError:
                        scenario === 'different error'
                            ? 'Missing Access'
                            : 'Unknown Channel',
                },
                now
            );
            const original = await store.getJob(found.id);
            const gaps = scenario === 'parent gap' ? ['20'] : ['30'];
            await store.closeGoneThreads(linkId, [], gaps, now);
            assert.deepEqual(await store.getJob(found.id), original);
        });
    }

    it('counts the closure note only on done jobs', async () => {
        const store = new PostgresHistoryStore(db);
        const now = new Date();
        const before = (await store.jobTotals(linkId)).closed;
        await store.ensureJob(linkId, 'thread', 'note', '20', now);
        const found = (await store.listJobs(linkId)).find(
            (j) => j.discordId === 'note'
        );
        assert.ok(found);
        await store.updateJob(
            found.id,
            {
                status: 'failed',
                lastError: 'closed: the thread no longer exists',
            },
            now
        );
        assert.equal((await store.jobTotals(linkId)).closed, before);
    });
});

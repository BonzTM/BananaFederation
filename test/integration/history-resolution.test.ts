import { up as pendingToken } from '../../src/core/db/migrations/00005-webhook-token-pending';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Sequelize } from 'sequelize';
import {
    runModuleMigrations,
    createModuleUmzug,
    MODULE_MIGRATION_NAMES,
} from '../../src/core/db/moduleMigrator';
import { TABLES as T } from '../../src/core/db/schema';
import { up as baseline } from '../../src/core/db/migrations/00001-baseline';
import { up as recovery } from '../../src/core/db/migrations/00003-relay-recovery';
import { runSyncCommand } from '../../src/modules/guild-sync/command';
import { PostgresGuildSyncStore } from '../../src/modules/guild-sync/store';
import { contentHash } from '../../src/modules/history/format';
import { PostgresHistoryStore } from '../../src/modules/history/store';
import { databaseAvailable } from '../../src/core/health/RelayHealth';
import { recoveryCounts } from '../../src/core/health/recoveryCounts';
import { rehearse, resumeUpgrade } from './history-rehearsal';
import { createRecordingLogger } from '../support/fakes';

const url = process.env.BF_TEST_POSTGRES_URL;
const name = 'bananafederation_test_history_resolution';
const link = { id: randomUUID(), discordGuildId: '100', fluxerGuildId: '101' };
const proof = {
    job: randomUUID(),
    source: '10',
    target: '400',
    author: '300',
    hook: '700',
};
const finalHash = contentHash('final private text');

async function setup() {
    const admin = new Sequelize(url!, { logging: false });
    try {
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
        await admin.query(`CREATE DATABASE ${name}`);
    } finally {
        await admin.close();
    }
    const parsed = new URL(url!);
    parsed.pathname = '/' + name;
    const db = new Sequelize(parsed.href, {
        logging: false,
        dialectOptions: { statement_timeout: 60000, lock_timeout: 10000 },
    });
    const ctx = {
        name: 'fixture',
        context: db.getQueryInterface(),
    } as Parameters<typeof baseline>[0];
    await baseline(ctx);
    await recovery(ctx);
    await pendingToken(ctx);
    await runModuleMigrations(db, createRecordingLogger());
    return db;
}

async function seed(db: Sequelize) {
    await db.query(
        `TRUNCATE guild_links,${T.historyOptOuts},${T.auditLog},queued_messages CASCADE`
    );
    await db.query(
        `INSERT INTO guild_links (id,"discordGuildId","fluxerGuildId","createdAt") VALUES ($1,'100','101',now())`,
        { bind: [link.id] }
    );
    await db.query(
        `INSERT INTO ${T.settings} ("guildLinkId",mode,"adminChannelId","updatedAt") VALUES ($1,'apply','201',now())`,
        { bind: [link.id] }
    );
    await db.query(
        `INSERT INTO ${T.objectMap} (id,"guildLinkId",kind,"discordId","fluxerId","createdBySync","createdAt","updatedAt")
        VALUES ($1,$2,'channel','200','400',true,now(),now())`,
        { bind: [randomUUID(), link.id] }
    );
    await db.query(
        `INSERT INTO ${T.historyJobs} (id,"guildLinkId",kind,"discordId","fluxerId","importWebhookId",status,"createdAt","updatedAt")
        VALUES ($1,$2,'channel','200','400','700','failed',now(),now())`,
        { bind: [proof.job, link.id] }
    );
}

async function reserve(db: Sequelize) {
    const store = new PostgresHistoryStore(db);
    const attempt = { ...proof, id: randomUUID() };
    await store.startMessage(
        {
            discordMessageId: proof.source,
            discordAuthorId: proof.author,
            fluxerMessageId: null,
            fluxerTargetId: proof.target,
            jobId: proof.job,
            webhookId: proof.hook,
            inThread: false,
            contentHash: contentHash('intended'),
        },
        new Date(),
        attempt.id
    );
    return attempt.id;
}

describe('Recovery of failed history settlements', { skip: !url }, () => {
    let db: Sequelize;
    before(async () => {
        db = await setup();
    });
    after(() => db?.close());
    beforeEach(() => seed(db));

    it('upgrades populated history and preserves recoverability', async (t) => {
        const stats = await rehearse(db, proof.job);
        const id = await reserve(db);
        const store = new PostgresHistoryStore(db);
        await store.finishMessage('10', '810', finalHash, id);
        assert.equal(
            (await store.importedByDiscordId('10'))?.fluxerMessageId,
            '810'
        );
        assert.equal(await store.unfinishedMessage(proof.job), null);
        if (process.env.BF_TEST_HISTORY_SCALE === '1')
            t.diagnostic(JSON.stringify(stats));
    });

    it('resumes an interrupted upgrade and accepts a legacy reservation', async () => {
        await resumeUpgrade(db, proof.job);
        const runner = createModuleUmzug(db);
        // Exercise the history rollback guard without reverting later migrations.
        await assert.rejects(
            runner.down({ migrations: ['00020-history-outcomes'] }),
            /unfinished history/
        );
        assert.deepEqual(
            (await runner.executed()).map((m) => m.name),
            MODULE_MIGRATION_NAMES
        );
        const store = new PostgresHistoryStore(db);
        await store.finishMessage('10', '810');
        assert.equal(await store.unfinishedMessage(proof.job), null);
    });

    it('refuses unrelated existing columns during migration', async () => {
        const runner = createModuleUmzug(db);
        await runner.down({ to: '00020-history-outcomes' });
        await db.query(
            `ALTER TABLE ${T.historyMessages} ADD COLUMN "deliveryOutcome" text`
        );
        try {
            await assert.rejects(runner.up(), /already exists/);
            const columns = await db
                .getQueryInterface()
                .describeTable(T.historyMessages);
            assert.equal(columns.deliveryOutcome.type, 'TEXT');
            assert.equal(columns.attemptId, undefined);
        } finally {
            await db.query(
                `ALTER TABLE ${T.historyMessages} DROP COLUMN "deliveryOutcome"`
            );
            await runner.up();
        }
    });

    it('retries a failed import with an unfinished send through sync history retry', async () => {
        const id = await reserve(db);
        const history = new PostgresHistoryStore(db);
        const result = await runSyncCommand(
            { type: 'history-retry' },
            link,
            '201',
            {
                store: new PostgresGuildSyncStore(db),
                retryHistory: (guild, now) => history.retryFailed(guild, now),
                isChannelLinked: async () => false,
                changed: () => {},
                now: () => new Date(),
            }
        );
        assert.deepEqual(result, {
            note: 'Restarted 1 failed history import.',
        });
        assert.equal((await history.getJob(proof.job))?.status, 'pending');
        assert.equal(
            (await history.unfinishedMessage(proof.job))?.attemptId,
            id
        );
    });

    it('samples unfinished and failed work independently', async () => {
        const id = await reserve(db);
        assert.equal(await databaseAvailable(db), true);
        const result = await recoveryCounts(db);
        assert.deepEqual(result, {
            historyHolds: 1,
            historyFailed: 1,
            archiveBlocked: 0,
            archiveFileProblems: 0,
        });
        await new PostgresHistoryStore(db).finishMessage(
            '10',
            '810',
            finalHash,
            id
        );
        assert.deepEqual(await recoveryCounts(db), {
            ...result,
            historyHolds: 0,
        });
    });

    it('restores a channel with an unfinished history send', async () => {
        await reserve(db);
        const store = new PostgresGuildSyncStore(db);
        const [m] = await store.loadObjectMap(link.id);
        await store.restoreCopy(
            link.id,
            {
                kind: 'channel',
                discordId: '200',
                fluxerId: '400',
                rowId: m.id,
                threads: [],
            },
            randomUUID(),
            new Date()
        );
        assert.equal((await store.loadObjectMap(link.id)).length, 0);
        assert.equal(
            await new PostgresHistoryStore(db).unfinishedMessage(proof.job),
            null
        );
    });

    it('prevents a stale attempt from changing the attachment fallback hash', async () => {
        const id = await reserve(db);
        const history = new PostgresHistoryStore(db);
        await assert.rejects(
            history.setContentHash('10', finalHash, randomUUID()),
            /reservation changed/
        );
        const pending = await history.unfinishedMessage(proof.job);
        assert.equal(pending?.discordMessageId, '10');
        assert.equal(pending?.attemptId, id);
        assert.equal(pending?.contentHash, contentHash('intended'));
        assert.ok(pending?.createdAt instanceof Date);
        const [audit] = await db.query(`SELECT op FROM ${T.auditLog}`);
        assert.equal(audit.length, 0);
    });
});

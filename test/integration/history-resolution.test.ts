import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Client } from 'discord.js';
import { Sequelize } from 'sequelize';
import {
    runAddonMigrations,
    createAddonUmzug,
} from '../../src/addons/db/migrator';
import { TABLES as T } from '../../src/addons/db/schema';
import { up as baseline } from '../../src/db/migrations/00001-baseline';
import { up as recovery } from '../../src/db/migrations/00003-relay-recovery';
import { inventory } from '../../src/relay-extras/copyReview/store';
import { report } from '../../src/relay-extras/copyReview/report';
import { scanDestination } from '../../src/relay-extras/copyReview/scan';
import {
    HISTORY_LOCK_KEY,
    LEADER_LOCK_KEY,
    PostgresGuildSyncStore,
} from '../../src/guild-sync/store';
import { contentHash } from '../../src/history/format';
import { PostgresHistoryStore } from '../../src/history/store';
import { HistoryRecovery } from '../../src/history/recovery/service';
import { databaseAvailable } from '../../src/services/RelayHealth';
import { recoveryCounts } from '../../src/addons/db/health';
import { rehearse, resumeUpgrade } from './history-rehearsal';
import { createRecordingLogger } from '../addons/fakes';

const url = process.env.BF_TEST_POSTGRES_URL;
const name = 'bananafederation_test_history_resolution';
const link = { id: randomUUID(), discordGuildId: '100', fluxerGuildId: '101' };
const scope = { operator: '777', guild: '100', channel: '200', target: '400' };
const timestamp = '2026-01-01T00:00:00.000Z';
const proof = {
    job: randomUUID(),
    link: link.id,
    channel: '200',
    target: '400',
    source: '10',
    author: '300',
    hook: '700',
    revision: Date.parse(timestamp),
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
    await runAddonMigrations(db, createRecordingLogger());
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

// Simulate a failed receipt UPDATE or rejected-send DELETE. The independent
// outcome write is allowed. No artificial evidence is supplied to the command.
async function stage(
    db: Sequelize,
    kind: 'accepted' | 'rejected' | 'unknown' = 'accepted'
) {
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
    if (kind === 'unknown') return;
    await db.query(`CREATE TRIGGER fail_receipt BEFORE DELETE OR UPDATE OF "fluxerMessageId"
        ON ${T.historyMessages} FOR EACH ROW EXECUTE FUNCTION test_failure()`);
    try {
        const op =
            kind === 'accepted'
                ? store.finishMessage('10', '810', finalHash, attempt)
                : store.dropMessage('10', null, attempt, 413);
        await assert.rejects(op, /held for review/);
    } finally {
        await db.query(`DROP TRIGGER fail_receipt ON ${T.historyMessages}`);
    }
}

function fixture(db: Sequelize) {
    const state = {
        now: 1000,
        writable: true,
        denied: false,
        edits: 0,
        target: '400',
        calls: 0,
        excluded: new Set<string>(),
        duringRead: async () => {},
    };
    const client = {
        rest: {
            get: async (path: string) => {
                state.calls++;
                if (path === '/channels/500')
                    return { id: '500', guild_id: '100', parent_id: null };
                if (path === '/channels/200')
                    return { id: '200', guild_id: '100', parent_id: '500' };
                assert.equal(path, '/channels/200/messages/10');
                return {
                    id: '10',
                    channel_id: '200',
                    author: { id: '300' },
                    timestamp,
                    edited_timestamp: state.edits
                        ? new Date(state.edits).toISOString()
                        : null,
                };
            },
        },
    } as unknown as Client;
    const service = new HistoryRecovery(
        db,
        scope,
        () => async (channel, id) => {
            state.calls++;
            assert.equal(channel, '400');
            assert.equal(id, '810');
            await state.duringRead();
            if (state.denied) return { status: 'inaccessible' };
            return {
                status: 'found',
                message: {
                    id,
                    channel_id: state.target,
                    webhook_id: '700',
                    content: 'final private text',
                },
            };
        },
        () => state.now
    );
    const stop = service.attach({
        client,
        writable: () => state.writable,
        excluded: state.excluded,
    });
    const run = (confirm?: string, actor = '777', admin = '201') =>
        service.run(
            { type: 'history-resolve', message: '10', confirm },
            link,
            admin,
            actor
        );
    return { state, run, stop };
}

type Fixture = ReturnType<typeof fixture>;
async function preview(f: Fixture) {
    const result = await f.run();
    if (typeof result === 'string') assert.fail(result);
    assert.doesNotMatch(result.note, /private|[0-9a-f]{64}/);
    const code = result.note.match(/confirm ([a-f0-9-]{36})/)?.[1];
    assert.ok(code);
    return code;
}

async function held(db: Sequelize) {
    const row = await new PostgresHistoryStore(db).unfinishedMessage(proof.job);
    assert.equal(row?.discordMessageId, '10');
    const [audit] = await db.query(`SELECT op FROM ${T.auditLog}`);
    assert.equal(audit.length, 0);
}

describe('Recovery of failed history settlements', { skip: !url }, () => {
    let db: Sequelize;
    before(async () => {
        db = await setup();
        await db.query(`CREATE FUNCTION test_failure() RETURNS trigger LANGUAGE plpgsql AS
            'BEGIN RAISE EXCEPTION ''fixture failure''; END'`);
    });
    after(() => db?.close());
    beforeEach(() => seed(db));

    it('upgrades populated history and preserves recoverability', async (t) => {
        const stats = await rehearse(db, proof.job);
        await stage(db);
        const f = fixture(db);
        const code = await preview(f);
        const start = performance.now();
        assert.equal(typeof (await f.run(code)), 'object');
        const confirmMs = performance.now() - start;
        const store = new PostgresHistoryStore(db);
        assert.equal(
            (await store.importedByDiscordId('10'))?.fluxerMessageId,
            '810'
        );
        assert.equal(await store.unfinishedMessage(proof.job), null);
        if (process.env.BF_TEST_HISTORY_SCALE === '1')
            t.diagnostic(JSON.stringify({ ...stats, confirmMs }));
    });

    it('resumes an interrupted upgrade and keeps legacy sends on hold', async () => {
        await resumeUpgrade(db, proof.job);
        const f = fixture(db);
        assert.equal(typeof (await f.run()), 'string');
        assert.equal(f.state.calls, 0);
        await held(db);
        await assert.rejects(createAddonUmzug(db).down(), /unfinished history/);
    });

    it('refuses unrelated existing columns during migration', async () => {
        const runner = createAddonUmzug(db);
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

    it('blocks review and resolution when two guild links claim the same pair', async () => {
        await stage(db);
        const f = fixture(db);
        const code = await preview(f);
        f.state.duringRead = async () => {
            await db.query(`WITH other AS (
            INSERT INTO guild_links (id,"discordGuildId","fluxerGuildId","createdAt")
              VALUES(gen_random_uuid(),'110','111',now()) RETURNING id
        ), job AS (
            INSERT INTO ${T.historyJobs} (id,"guildLinkId",kind,"discordId","fluxerId",status,"createdAt","updatedAt")
              SELECT gen_random_uuid(),id,'channel','200','400','failed',now(),now() FROM other RETURNING id
        ) INSERT INTO ${T.historyMessages} ("discordMessageId","jobId","discordAuthorId","fluxerTargetId","inThread","webhookId","createdAt")
        SELECT '12',id,'301','400',false,'700',now() FROM job`);
        };
        assert.equal(typeof (await f.run(code)), 'string');
        const calls = f.state.calls;
        assert.equal(typeof (await f.run()), 'string');
        assert.equal(f.state.calls, calls);
        await held(db);
        const s = {
            kind: 'history' as const,
            discord: '200',
            fluxer: '400',
            after: null,
        };
        await assert.rejects(inventory(db, s), /ambiguous copy route/);
        await assert.rejects(
            scanDestination(db, s, null, async () =>
                assert.fail('unexpected remote read')
            ),
            /ambiguous copy route/
        );
    });

    it('samples unfinished and failed work independently and clears resolved holds', async () => {
        assert.equal(await databaseAvailable(db), true);
        await stage(db);
        const result = await recoveryCounts(db);
        assert.deepEqual(result, {
            historyHolds: 1,
            historyFailed: 1,
            threadHolds: 0,
            archiveBlocked: 0,
            archiveFileProblems: 0,
        });
        const f = fixture(db);
        assert.equal(typeof (await f.run(await preview(f))), 'object');
        assert.deepEqual(await recoveryCounts(db), {
            ...result,
            historyHolds: 0,
        });
    });

    it('reports saved evidence without classifying an unfinished send as delivered', async () => {
        await stage(db);
        const s = {
            kind: 'history' as const,
            discord: '200',
            fluxer: '400',
            after: null,
        };
        const local = await report(s, await inventory(db, s));
        assert.equal(local.entries[0].delivery, 'unknown');
        assert.equal(local.entries[0].evidence, 'receipt');
        assert.doesNotMatch(JSON.stringify(local), /private|[a-f0-9]{64}/);
        const scan = await scanDestination(db, s, null, async () => ({
            status: 'found',
            message: [{ id: '810', channel_id: '400', webhook_id: '700' }],
        }));
        assert.equal(scan.entries[0].status, 'receipt');
    });

    it('blocks restoration inside the transaction even for a hold without evidence', async () => {
        await stage(db, 'unknown');
        const store = new PostgresGuildSyncStore(db);
        const [m] = await store.loadObjectMap(link.id);
        assert.ok(await store.hasHistoryHold(link.id, '200'));
        await assert.rejects(
            store.restoreCopy(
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
            ),
            /Unconfirmed history/
        );
        assert.equal((await store.loadObjectMap(link.id)).length, 1);
        await held(db);
    });

    it('prevents a stale attempt from changing the attachment fallback hash', async () => {
        await stage(db, 'unknown');
        await assert.rejects(
            new PostgresHistoryStore(db).setContentHash(
                '10',
                finalHash,
                randomUUID()
            ),
            /reservation changed/
        );
        await held(db);
    });

    it('protects the parent of a held thread and verifies its current webhook', async () => {
        await stage(db);
        await db.query(`UPDATE ${T.historyJobs} SET kind='thread',"parentDiscordId"='500',"importWebhookId"=null;
            UPDATE ${T.historyMessages} SET "inThread"=true;
            UPDATE ${T.objectMap} SET kind='thread'`);
        await db.query(
            `INSERT INTO channel_links (id,"guildLinkId","discordChannelId","fluxerChannelId","discordWebhookId",
            "fluxerWebhookId","discordWebhookToken","fluxerWebhookToken","linkId","createdAt")
            VALUES (gen_random_uuid(),$1,'500','600','701','700','fixture','fixture','fixture',now())`,
            { bind: [link.id] }
        );
        const store = new PostgresGuildSyncStore(db);
        assert.ok(await store.hasHistoryHold(link.id, '500'));
        const f = fixture(db);
        const code = await preview(f);
        await db.query(`UPDATE channel_links SET "fluxerWebhookId"='702'`);
        assert.equal(typeof (await f.run(code)), 'string');
        await held(db);
        await db.query(`UPDATE channel_links SET "fluxerWebhookId"='700'`);
        assert.equal(typeof (await f.run(await preview(f))), 'object');
        assert.equal(await store.hasHistoryHold(link.id, '500'), false);
    });

    it('rejects a malformed receipt before reading provider data', async () => {
        await stage(db);
        await db.query(
            `UPDATE ${T.historyMessages} SET "deliveryOutcome"="deliveryOutcome" #- '{outcome,hash}'`
        );
        const f = fixture(db);
        assert.equal(typeof (await f.run()), 'string');
        assert.equal(f.state.calls, 0);
        await held(db);
    });

    it('binds the exact verified receipt and audits once without restarting the job', async () => {
        await stage(db);
        const f = fixture(db);
        const code = await preview(f);
        await held(db);
        assert.equal(typeof (await f.run(code)), 'object');
        assert.equal(typeof (await f.run(code)), 'string');
        assert.equal(f.state.calls, 6);
        const store = new PostgresHistoryStore(db);
        const copy = await store.importedByDiscordId('10');
        assert.equal(copy?.fluxerMessageId, '810');
        assert.equal(copy?.contentHash, finalHash);
        assert.equal((await store.getJob(proof.job))?.status, 'failed');
        const [audit] = await db.query(
            `SELECT op,"sourceId","destId",after->>'operator' AS actor FROM ${T.auditLog}`
        );
        assert.deepEqual(audit, [
            {
                op: 'history-confirm',
                sourceId: '10',
                destId: '810',
                actor: '777',
            },
        ]);
    });

    it('releases only a definite rejection and permits a separate retry', async () => {
        await stage(db, 'rejected');
        const f = fixture(db);
        const store = new PostgresHistoryStore(db);
        assert.equal(await store.retryFailed(link.id, new Date()), 0);
        assert.equal(typeof (await f.run(await preview(f))), 'object');
        assert.equal(f.state.calls, 4);
        assert.equal(await store.importedByDiscordId('10'), null);
        assert.equal(await store.retryFailed(link.id, new Date()), 1);
        const [audit] = await db.query(
            `SELECT op,after->>'rejection' AS status FROM ${T.auditLog}`
        );
        assert.deepEqual(audit, [{ op: 'history-release', status: '413' }]);
    });

    it('refuses ambiguous sends and prevents downgrade with holds', async () => {
        await stage(db, 'unknown');
        const f = fixture(db);
        assert.equal(typeof (await f.run()), 'string');
        assert.equal(f.state.calls, 0);
        await assert.rejects(createAddonUmzug(db).down(), /unfinished history/);
        await held(db);
    });

    it('requires the operator, admin channel, preview, time window and running add-on', async () => {
        await stage(db);
        const f = fixture(db);
        assert.equal(typeof (await f.run(undefined, '888')), 'string');
        assert.equal(typeof (await f.run(undefined, '777', '202')), 'string');
        assert.equal(typeof (await f.run(randomUUID())), 'string');
        assert.equal(f.state.calls, 0);
        const first = await preview(f);
        f.state.now += 120000;
        assert.equal(typeof (await f.run(first)), 'string');
        const second = await preview(f);
        f.stop();
        assert.equal(typeof (await f.run(second)), 'string');
        await held(db);
    });

    for (const [label, change] of [
        [
            'read-only',
            (f: Fixture) => {
                f.state.writable = false;
            },
        ],
        [
            'destination denial',
            (f: Fixture) => {
                f.state.denied = true;
            },
        ],
        [
            'wrong target',
            (f: Fixture) => {
                f.state.target = '401';
            },
        ],
        [
            'edited source',
            (f: Fixture) => {
                f.state.edits = Date.now();
            },
        ],
        [
            'excluded category',
            (f: Fixture) => {
                f.state.excluded.add('500');
            },
        ],
    ] as const)
        it(`refuses ${label} on confirmation`, async () => {
            await stage(db);
            const f = fixture(db);
            const code = await preview(f);
            change(f);
            assert.equal(typeof (await f.run(code)), 'string');
            await held(db);
        });

    for (const [label, sql] of [
        [
            'opt-out',
            `INSERT INTO ${T.historyOptOuts} ("discordUserId","createdAt") VALUES ('300',now())`,
        ],
        ['kill switch', `UPDATE ${T.settings} SET "killSwitch"=true`],
        [
            'new mapping generation',
            `UPDATE ${T.objectMap} SET id=gen_random_uuid()`,
        ],
        [
            'pending relay receipt',
            `INSERT INTO queued_messages (id,direction,"channelLinkId","sourceMessageId","deliveredMessageId",payload,"createdAt")
            VALUES (gen_random_uuid(),'discord_to_fluxer',gen_random_uuid(),'11','810','',now())`,
        ],
    ])
        it(`refuses a concurrent ${label} after the remote read`, async () => {
            await stage(db);
            const f = fixture(db);
            const code = await preview(f);
            f.state.duringRead = async () => {
                await db.query(sql);
            };
            assert.equal(typeof (await f.run(code)), 'string');
            await held(db);
        });

    for (const [label, blocker] of [
        ['audit maintenance', `LOCK TABLE ${T.auditLog} IN SHARE MODE`],
        ['busy queue', 'LOCK TABLE queued_messages IN ROW EXCLUSIVE MODE'],
        [
            'reserved row',
            `SELECT "discordMessageId" FROM ${T.historyMessages} FOR UPDATE`,
        ],
    ] as const)
        it(`refuses confirmation during ${label} before changing history`, async (t) => {
            await stage(db);
            const f = fixture(db);
            const code = await preview(f);
            let writes = 0;
            await db.transaction(async (transaction) => {
                await db.query(blocker, { transaction });
                db.addHook('afterQuery', 'count-updates', (_opts, q) => {
                    if (
                        'sql' in q &&
                        typeof q.sql === 'string' &&
                        q.sql.startsWith(`UPDATE ${T.historyMessages}`)
                    )
                        writes++;
                });
                const start = performance.now();
                try {
                    assert.equal(typeof (await f.run(code)), 'string');
                } finally {
                    db.removeHook('afterQuery', 'count-updates');
                    t.diagnostic(
                        `refusal took ${Math.round(performance.now() - start)} ms`
                    );
                }
            });
            await held(db);
            assert.equal(writes, 0);
            assert.equal(typeof (await f.run(await preview(f))), 'object');
        });

    it('rolls back the entire resolution if auditing fails', async () => {
        await stage(db);
        const f = fixture(db);
        await db.query(
            `CREATE TRIGGER fail_audit BEFORE INSERT ON ${T.auditLog} FOR EACH ROW EXECUTE FUNCTION test_failure()`
        );
        try {
            assert.equal(typeof (await f.run(await preview(f))), 'string');
            await held(db);
        } finally {
            await db.query(`DROP TRIGGER fail_audit ON ${T.auditLog}`);
        }
    });

    for (const key of [LEADER_LOCK_KEY, HISTORY_LOCK_KEY])
        it(`leaves a hold intact during writer lock ${key}`, async () => {
            await stage(db);
            const f = fixture(db);
            const code = await preview(f);
            await db.transaction(async (transaction) => {
                await db.query('SELECT pg_advisory_xact_lock($1)', {
                    bind: [key],
                    transaction,
                });
                assert.equal(typeof (await f.run(code)), 'string');
            });
            await held(db);
        });

    it('admits a single confirmation across processes', async () => {
        await stage(db);
        const a = fixture(db),
            b = fixture(db);
        const [first, second] = await Promise.all([preview(a), preview(b)]);
        const results = await Promise.all([a.run(first), b.run(second)]);
        assert.equal(results.filter((r) => typeof r === 'object').length, 1);
        const [rows] = await db.query(`SELECT op FROM ${T.auditLog}`);
        assert.equal(rows.length, 1);
    });
});

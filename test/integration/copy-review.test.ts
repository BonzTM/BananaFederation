import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Sequelize } from 'sequelize';
import { runAddonMigrations } from '../../src/addons/db/migrator';
import { TABLES as T } from '../../src/addons/db/schema';
import { completeMessage } from '../../src/archive/parse';
import { PostgresArchiveStore } from '../../src/archive/store';
import { up as recovery } from '../../src/db/migrations/00003-relay-recovery';
import { openReviewDatabase } from '../../src/db/review';
import { contentHash } from '../../src/history/format';
import { scanDestination } from '../../src/relay-extras/copyReview/scan';
import { inventory } from '../../src/relay-extras/copyReview/store';
import { report } from '../../src/relay-extras/copyReview/report';
import { createRecordingLogger } from '../addons/fakes';
import { attachment, rawMessage, progress } from '../archive/fakes';
import { up as baseline } from '../../src/db/migrations/00001-baseline';

const database = 'bananafederation_test_copy_review';
const url = process.env.BF_TEST_POSTGRES_URL;
const guild = randomUUID();
const link = randomUUID();
const scope = {
    kind: 'channel' as const,
    discord: '200',
    fluxer: '400',
    after: null,
};

async function seed(db: Sequelize) {
    await baseline({
        name: '00001-baseline',
        context: db.getQueryInterface(),
    } as Parameters<typeof baseline>[0]);
    await recovery({
        name: '00003-relay-recovery',
        context: db.getQueryInterface(),
    } as Parameters<typeof recovery>[0]);
    await runAddonMigrations(db, createRecordingLogger());
    await db.query(
        `INSERT INTO guild_links (id,"discordGuildId","fluxerGuildId","createdAt")
        VALUES ($1,'100','101',now())`,
        { bind: [guild] }
    );
    await db.query(
        `INSERT INTO channel_links (id,"guildLinkId","discordChannelId","fluxerChannelId","discordWebhookId",
        "fluxerWebhookId","discordWebhookToken","fluxerWebhookToken","linkId","createdAt")
        VALUES ($1,$2,'200','400','600','700','private','private','fixture',now())`,
        { bind: [link, guild] }
    );
    for (const id of ['10', '11', '12', '13', '14']) {
        await db.query(
            `INSERT INTO message_links (id,"channelLinkId","guildLinkId","discordMessageId","fluxerMessageId","createdAt")
            VALUES ($1,$2,$3,$4,$5,now())`,
            { bind: [randomUUID(), link, guild, id, '8' + id] }
        );
    }
    await seedArchive(db);
    await seedQueue(db);
    await seedThreads(db);
    await seedHistory(db);
}

async function seedArchive(db: Sequelize) {
    const store = new PostgresArchiveStore(db);
    const now = new Date();
    await store.ensureChannels(
        [
            progress(),
            progress({ channelId: '201', kind: 'thread', parentId: '200' }),
        ],
        now
    );
    const rows = Array.from({ length: 29 }, (_, i) => {
        const message = completeMessage(
            rawMessage(String(i + 10), {
                content: 'private content',
                type: 0,
                edited_timestamp: i === 12 ? '2026-01-01T00:00:00Z' : null,
                author: { id: i === 3 ? '301' : '300', username: 'fixture' },
                webhook_id: i === 2 ? '600' : null,
                attachments: i === 0 ? [attachment('41', 10)] : [],
            })
        );
        assert.ok(message);
        return { message, redacted: i === 1 };
    });
    await store.saveMessages('100', rows, now);
    await db.query(
        `INSERT INTO ${T.historyOptOuts} ("discordUserId","createdAt") VALUES ('301',now())`
    );
}

async function seedQueue(db: Sequelize) {
    for (const [id, receipt, unknown, count] of [
        ['14', '999', false, 1],
        ['15', null, true, 1],
        ['16', '816', false, 1],
        ['17', null, false, 0],
        ['18', null, false, 20],
        ['35', '899', false, 1],
        ['36', '899', false, 1],
    ]) {
        await db.query(
            `INSERT INTO queued_messages (id,"channelLinkId",direction,"sourceMessageId","deliveredMessageId",uncertain,"retryCount",payload,"createdAt")
            VALUES ($1,$2,'discord_to_fluxer',$3,$4,$5,$6,'hidden queue body',now())`,
            { bind: [randomUUID(), link, id, receipt, unknown, count] }
        );
    }
}

async function seedThreads(db: Sequelize) {
    const map = randomUUID();
    await db.query(
        `INSERT INTO ${T.objectMap} (id,"guildLinkId",kind,"discordId","fluxerId","createdBySync","createdAt","updatedAt")
        VALUES ($1,$2,'thread','201','401',true,now(),now())`,
        { bind: [map, guild] }
    );
    await db.query(
        `INSERT INTO ${T.threadMessages} ("guildLinkId","discordThreadId","fluxerThreadId","discordMessageId","fluxerMessageId","createdAt")
        VALUES ($1,'201','401','42','842',now())`,
        { bind: [guild] }
    );
    for (const [message, mapping] of [
        ['43', map],
        ['44', randomUUID()],
    ]) {
        await db.query(
            `INSERT INTO ${T.threadDeliveries} (id,"mapId","guildLinkId",side,"discordId","fluxerId","messageId","receiptId","createdAt")
            VALUES ($1,$2,$3,'discord','201','401',$4,$5,now())`,
            { bind: [randomUUID(), mapping, guild, message, '8' + message] }
        );
    }
}

async function seedHistory(db: Sequelize) {
    const job = randomUUID();
    await db.query(
        `INSERT INTO ${T.historyJobs} (id,"guildLinkId",kind,"discordId",status,"createdAt","updatedAt")
        VALUES ($1,$2,'channel','200','done',now(),now())`,
        { bind: [job, guild] }
    );
    await db.query(
        `INSERT INTO ${T.historyMessages} ("discordMessageId","jobId","discordAuthorId","fluxerMessageId","fluxerTargetId","webhookId","contentHash","inThread","createdAt")
        VALUES ('52',$1,'300','852','400','700',$2,false,now()),('53',$1,'300','853','400','700',$2,false,now()),('20',$1,'300','820','410','710',$2,true,now()),('21',$1,'300',NULL,'410','710',NULL,true,now()),
               ('45',$1,'301','845','410','710',NULL,true,now()),
               ('24',$1,'300','824','412','710',$2,true,now()),
               ('22',$1,'300','822','411','710',$2,true,'2025-12-01'),
               ('23',$1,'302','823','411','710',$2,true,'2025-12-01')`,
        { bind: [job, contentHash('sent text')] }
    );
}

describe('Read-only copy inventory on PostgreSQL', { skip: !url }, () => {
    let reader: Sequelize;
    before(async () => {
        const admin = new Sequelize(url!, { logging: false });
        try {
            await admin.query(`DROP DATABASE IF EXISTS ${database}`);
            await admin.query(`CREATE DATABASE ${database}`);
        } finally {
            await admin.close();
        }
        const parsed = new URL(url!);
        parsed.pathname = '/' + database;
        const db = new Sequelize(parsed.href, { logging: false });
        try {
            await seed(db);
        } finally {
            await db.close();
        }
        reader = openReviewDatabase({
            BF_DB_DIALECT: 'postgres',
            BF_DB_NAME: database,
            BF_DB_HOST: parsed.hostname,
            BF_DB_USER: decodeURIComponent(parsed.username),
            BF_DB_PORT: parsed.port || '5432',
            BF_DB_PASS: decodeURIComponent(parsed.password) || 'fixture',
        });
    });
    after(async () => reader?.close());

    const item = (
        id: string,
        channel_id = '400',
        webhook_id: string | null = '700'
    ) => ({
        id,
        channel_id,
        webhook_id,
        guild_id: '101',
        content: 'private text',
        author: { id: '7365' },
        attachments: [{ url: 'sensitive' }],
    });
    const page = (message: unknown) => async () => ({
        status: 'found' as const,
        message,
    });

    it('accounts for shared webhook history, unmatched posts and conflicting receipts', async () => {
        const messages = [
            '810',
            '814',
            '816',
            '842',
            '852',
            '899',
            '900',
            '999',
            '1000',
        ].map((id) => item(id));
        const result = await scanDestination(
            reader,
            scope,
            null,
            page([
                ...messages,
                item('802', '400', null),
                item('902', '400', '777'),
            ])
        );
        assert.ok(result.complete);
        assert.equal(result.next, '802');
        assert.deepEqual(
            result.entries.map((row) => [row.fluxerId, row.status]),
            [
                ['1000', 'unrecorded'],
                ['999', 'conflict'],
                ['900', 'unrecorded'],
                ['899', 'conflict'],
                ['852', 'history'],
                ['842', 'conflict'],
                ['816', 'receipt'],
                ['814', 'conflict'],
                ['810', 'channel'],
            ]
        );
        assert.equal(result.findings, 7);
        assert.doesNotMatch(
            JSON.stringify(result),
            /private|sensitive|7365|902|777|700/
        );
    });

    it('keeps stale thread bindings separate from scoped receipts', async () => {
        const s = {
            ...scope,
            kind: 'thread' as const,
            discord: '201',
            fluxer: '401',
        };
        const result = await scanDestination(
            reader,
            s,
            null,
            page(['842', '843', '844'].map((id) => item(id, '401')))
        );
        assert.deepEqual(
            result.entries.map((r) => r.status),
            ['conflict', 'receipt', 'thread']
        );
        assert.equal(result.findings, 2);
    });

    it('uses import hooks for the exact destination including unfinished reservations', async () => {
        const s = { ...scope, kind: 'history' as const, fluxer: '410' };
        const result = await scanDestination(
            reader,
            s,
            '999',
            page([
                item('820', '410', '710'),
                item('821', '410', '710'),
                item('822', '410'),
            ])
        );
        assert.deepEqual(result.entries, [
            { fluxerId: '821', status: 'unrecorded' },
            { fluxerId: '820', status: 'history' },
        ]);
        assert.equal(result.next, '820');
        assert.equal(result.findings, 1);
    });

    it('validates the route before reading and keeps the cursor on failure', async () => {
        let calls = 0;
        const denied = async () => {
            calls++;
            return { status: 'inaccessible' as const };
        };
        await assert.rejects(
            scanDestination(reader, { ...scope, discord: '202' }, null, denied)
        );
        await assert.rejects(
            scanDestination(reader, { ...scope, after: '123' }, null, denied)
        );
        await assert.rejects(scanDestination(reader, scope, '0', denied));
        assert.equal(calls, 0);
        const result = await scanDestination(reader, scope, '999', denied);
        assert.equal(result.complete, false);
        assert.equal(result.next, '999');
        assert.equal(result.findings, null);
        assert.equal(calls, 1);
    });

    it('rejects malformed pages atomically and requires an empty page to stop', async () => {
        const ok = item('810');
        for (const bad of [
            null,
            {},
            [ok, ok],
            [ok, item('999')],
            [ok, item('1', '401')],
            [ok, { ...item('812'), guild_id: '999' }],
            [item('1', '400', 'bad')],
            [item('0')],
            Array.from({ length: 26 }, (_, i) => item(String(i + 1))),
        ]) {
            const result = await scanDestination(
                reader,
                scope,
                '999',
                page(bad)
            );
            assert.equal(result.complete, false);
            assert.deepEqual(result.entries, []);
            assert.equal(result.next, '999');
        }
        const result = await scanDestination(reader, scope, '999', page([]));
        assert.equal(result.complete, true);
        assert.equal(result.next, null);
        const other = await scanDestination(
            reader,
            scope,
            '999',
            page([item('888', '400', null)])
        );
        assert.equal(other.next, '888');
        assert.deepEqual(other.entries, []);
    });

    it('keeps archived text, attachment names and rendered hashes out of default inventories', async () => {
        const local = await inventory(reader, scope);
        const imported = await inventory(reader, {
            ...scope,
            kind: 'history',
            fluxer: '410',
        });
        assert.doesNotMatch(
            JSON.stringify([local, imported]),
            /private|hidden queue|cdn|\.png|[0-9a-f]{64}/
        );
        assert.equal(imported.entries[0].hash, null);
        assert.equal(
            (await report(scope, local)).entries[0].source,
            'recorded'
        );
    });

    it('separates queue holds, missing links, reverse copies and protected rows', async () => {
        const page = await inventory(reader, scope, 'comparison');
        assert.equal(page.entries.length, 25);
        assert.equal(page.next, '34');
        assert.equal(page.entries[3].source, null);
        const calls: string[] = [];
        const result = await report(
            scope,
            page,
            async (channel, id) => {
                calls.push(id);
                return {
                    status: 'found',
                    message: {
                        id,
                        channel_id: channel,
                        webhook_id: '700',
                        content: 'private content',
                        attachments: [],
                    },
                };
            },
            undefined,
            async () => {}
        );
        assert.deepEqual(calls, ['810', '816']);
        assert.deepEqual(
            result.entries.slice(0, 10).map((r) => r.delivery),
            [
                'mapped',
                'mapped',
                'mapped',
                'mapped',
                'conflict',
                'in_flight',
                'receipt',
                'pending',
                'terminal',
                'unmapped',
            ]
        );
        assert.deepEqual(
            result.entries.slice(0, 4).map((r) => r.source),
            ['available', 'protected', 'reverse', 'protected']
        );
        assert.match(JSON.stringify(result.entries[0]), /fewer/);
        assert.doesNotMatch(
            JSON.stringify(result),
            /private|hidden|cdn|fixture|\.png/
        );
        const tail = await inventory(reader, { ...scope, after: page.next });
        assert.deepEqual(
            tail.entries.map((r) => r.sourceId),
            ['35', '36', '37', '38']
        );
        assert.equal(tail.next, null);
        assert.deepEqual(
            tail.entries.map((e) => e.delivery),
            ['conflict', 'conflict', 'unmapped', 'unmapped']
        );
        assert.equal(page.entries[4].conflictingReceipt, '999');
        assert.equal(result.counts.differences, 1);
        assert.equal(result.counts.skipped, 3);
    });

    it('does not certify an older rendering or request a conflicting author', async () => {
        const s = { ...scope, kind: 'history' as const, fluxer: '411' };
        const page = await inventory(reader, s, 'comparison');
        const ids: string[] = [];
        const result = await report(
            s,
            page,
            async (channel, id) => {
                ids.push(id);
                return {
                    status: 'found',
                    message: {
                        id,
                        channel_id: channel,
                        webhook_id: '710',
                        content: 'sent text',
                    },
                };
            },
            undefined,
            async () => {}
        );
        assert.deepEqual(ids, ['822']);
        assert.equal(result.entries[0].editedAfterImport, true);
        assert.equal(result.entries[1].delivery, 'conflict');
        assert.equal(result.counts.unresolved, 2);
    });

    it('validates both endpoints and the active thread generation', async () => {
        await assert.rejects(
            inventory(reader, { ...scope, fluxer: '401' }),
            /route/
        );
        const page = await inventory(reader, {
            ...scope,
            kind: 'thread',
            discord: '201',
            fluxer: '401',
        });
        assert.deepEqual(
            page.entries.map((r) => r.delivery),
            ['mapped', 'receipt', 'conflict']
        );
        assert.equal(page.route.fluxerHook, '700');
    });

    it('uses the import target, stored rendering and history author opt-out', async () => {
        const s = { ...scope, kind: 'history' as const, fluxer: '410' };
        const page = await inventory(reader, s, 'comparison');
        const result = await report(
            s,
            page,
            async (channel, id) => ({
                status: 'found',
                message: {
                    id,
                    channel_id: channel,
                    webhook_id: '710',
                    content: 'sent text',
                },
            }),
            undefined,
            async () => {}
        );
        assert.deepEqual(
            result.entries.map((r) => r.status),
            ['found', 'unresolved', 'skipped']
        );
        assert.equal(result.entries[2].source, 'protected');
        assert.match(JSON.stringify(result.entries[0]), /renderMatch/);
        assert.equal(result.findings, 2);
    });
});

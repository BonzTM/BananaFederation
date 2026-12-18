import { spawnSync } from 'node:child_process';
import {
    checkFluxerLayout,
    parseRewrite,
} from '../../src/modules/fluxer-db/rewrite/preflight';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { DataTypes, QueryTypes, Sequelize } from 'sequelize';
import { runModuleMigrations } from '../../src/core/db/moduleMigrator';
import { TABLES } from '../../src/core/db/schema';
import { bigintValue, bucketOf } from '../../src/modules/fluxer-db/keys';
import {
    keyFrom,
    primaryKey,
} from '../../src/modules/fluxer-db/rewrite/kvRows';
import {
    BridgeThreads,
    ThreadJob,
    threadFluxer,
} from '../../src/modules/fluxer-db/rewrite/threadJob';
import { createRecordingLogger } from '../support/fakes';

/** Moving a forum post to its Discord ID, on Postgres. */
const url = process.env.BF_TEST_POSTGRES_URL;
const FLUXER = 'bananafederation_test_threads_fluxer';
const BRIDGE = 'bananafederation_test_threads_bridge';
const EPOCH = BigInt(1_420_070_400_000);
const idAt = (iso: string, n = 0) =>
    (((BigInt(Date.parse(iso)) - EPOCH) << BigInt(22)) + BigInt(n)).toString();

const GUILD = '1564000000000000003';
const PARENT = '1575000000000000007';
const WEBHOOK = '1575400000000000009';
const BOT = '1564000000000000004';
const USER = '1564000000000000002';
const OLD = '1575348674089713664';
const COPY_OLD = '1575348674089713700';
const PIN_MSG = '1575348674089713800';
const NEW = idAt('2019-05-01T10:00:00Z');
const COPY_NEW = idAt('2019-05-01T10:05:00Z');
const GUILD_LINK = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-000000000002';
const big = bigintValue;
const date = (value: string) => ({ __fluxer_type: 'date', value });

function databaseUrl(base: string, name: string): string {
    const parsed = new URL(base);
    parsed.pathname = `/${name}`;
    return parsed.toString();
}

async function freshDatabase(name: string): Promise<Sequelize> {
    const admin = new Sequelize(url ?? '', { logging: false });
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.close();
    return new Sequelize(databaseUrl(url ?? '', name), { logging: false });
}

/** Inserts a row keyed as Fluxer keys it; `parts` is the partition's length. */
async function kv(
    db: Sequelize,
    table: string,
    data: Record<string, unknown>,
    parts?: number
) {
    const columns =
        table === 'webhooks' || table === 'guild_thread_state'
            ? [Object.keys(data)[0] ?? '']
            : primaryKey(table);
    const key = keyFrom(data, columns);
    const partition = parts
        ? key.split('\u001f').slice(0, parts).join('\u001f')
        : key;
    const id = (data.message_id as { value?: string } | undefined)?.value;
    const sort =
        table === 'messages' || table === 'message_reactions' ? id : null;
    await db.query(
        `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data, sort_id) VALUES ($1, $2, $3, $4::jsonb, $5::bigint)`,
        { bind: [table, partition, key, JSON.stringify(data), sort ?? null] }
    );
}

const message = (
    channel: string,
    id: string,
    fields: Record<string, unknown> = {}
) => ({
    type: 0,
    flags: 0,
    version: 1,
    bucket: bucketOf(id),
    channel_id: big(channel),
    message_id: big(id),
    has_reaction: false,
    ...fields,
});

async function seedFluxer(db: Sequelize): Promise<void> {
    await db.query('TRUNCATE fluxer_kv');
    await kv(db, 'webhooks', {
        webhook_id: big(WEBHOOK),
        channel_id: big(PARENT),
    });
    await kv(db, 'guild_thread_state', {
        guild_id: big(GUILD),
        search_backfilled_at: date('2026-10-26T17:40:43.534Z'),
    });
    await kv(db, 'channels', {
        channel_id: big(OLD),
        soft_deleted: false,
        type: 11,
        parent_id: big(PARENT),
        owner_id: big(WEBHOOK),
        last_message_id: big(PIN_MSG),
        indexed_at: date('2026-11-26T00:00:00Z'),
    });
    await kv(db, 'channels', {
        channel_id: big(PARENT),
        soft_deleted: false,
        type: 15,
        last_message_id: big(OLD),
    });
    await kv(db, 'thread_state', {
        thread_id: big(OLD),
        parent_id: big(PARENT),
        guild_id: big(GUILD),
        archived: true,
        archive_timestamp: date('2026-11-26T04:51:57.828Z'),
        has_starter: true,
    });
    await kv(db, 'thread_stats', { thread_id: big(OLD), message_count: 2 });
    await kv(
        db,
        'threads_by_parent',
        {
            parent_id: big(PARENT),
            thread_id: big(OLD),
            guild_id: big(GUILD),
            type: 11,
        },
        1
    );
    await kv(
        db,
        'archived_threads_by_parent',
        {
            parent_id: big(PARENT),
            is_private: false,
            archive_timestamp: date('2026-11-26T04:51:57.828Z'),
            thread_id: big(OLD),
            guild_id: big(GUILD),
        },
        2
    );
    await kv(
        db,
        'thread_members',
        {
            thread_id: big(OLD),
            user_id: big(BOT),
            guild_id: big(GUILD),
            parent_id: big(PARENT),
        },
        1
    );
    await kv(db, 'channel_state', {
        channel_id: big(OLD),
        created_bucket: bucketOf(OLD),
        last_message_id: big(PIN_MSG),
        last_message_bucket: bucketOf(PIN_MSG),
        has_messages: true,
    });
    await kv(
        db,
        'channel_message_buckets',
        {
            channel_id: big(OLD),
            bucket: bucketOf(OLD),
            updated_at: date('2026-11-26T00:00:00Z'),
        },
        1
    );
    await kv(
        db,
        'messages',
        message(OLD, OLD, {
            webhook_id: big(WEBHOOK),
            webhook_name: 'Jake',
            content: 'post body\n*Originally posted 2019-05-01 10:00 UTC*',
        }),
        2
    );
    await kv(
        db,
        'messages',
        message(OLD, COPY_OLD, {
            webhook_id: big(WEBHOOK),
            webhook_name: 'Jake',
            content:
                'reply\nReactions: 👍 2\n*Originally posted 2019-05-01 10:05 UTC*',
            embeds: [{ color: 0x0b0d0e, author: { name: 'jake ↩️' } }],
            attachments: [
                {
                    attachment_id: big('1575000000000000008'),
                    filename: 'a.png',
                },
            ],
        }),
        2
    );
    await kv(
        db,
        'messages',
        message(OLD, PIN_MSG, { type: 6, author_id: big(BOT), content: '' }),
        2
    );
    await kv(
        db,
        'message_reactions',
        {
            channel_id: big(OLD),
            bucket: bucketOf(COPY_OLD),
            message_id: big(COPY_OLD),
            emoji_id: big('0'),
            emoji_name: '🎉',
            user_id: big(BOT),
            emoji_animated: false,
        },
        2
    );
    await kv(db, 'channel_pins', {
        channel_id: big(OLD),
        pinned_timestamp: date('2026-11-26T18:15:10.978Z'),
        message_id: big(COPY_OLD),
    });
    await kv(db, 'attachment_lookup', {
        channel_id: big(OLD),
        attachment_id: big('1575000000000000008'),
        filename: 'a.png',
        message_id: big(COPY_OLD),
    });
    await kv(db, 'attachment_decay_by_id', {
        attachment_id: big('1575000000000000008'),
        channel_id: big(OLD),
        message_id: big(COPY_OLD),
        filename: 'a.png',
    });
    await kv(db, 'messages_by_author_id_v2', {
        author_id: big(BOT),
        message_id: big(PIN_MSG),
        channel_id: big(OLD),
    });
    await kv(db, 'read_states', {
        user_id: big(USER),
        channel_id: big(OLD),
        message_id: big(COPY_OLD),
        mention_count: 0,
    });
    await kv(
        db,
        'messages',
        message(PARENT, '1575348674089713664', {
            type: 18,
            message_reference: {
                type: 0,
                guild_id: null,
                channel_id: big(OLD),
                message_id: null,
            },
        }),
        2
    );
}

async function seedBridge(db: Sequelize): Promise<void> {
    await db.query(
        `TRUNCATE ${TABLES.historyMessages}, ${TABLES.historyJobs}, ${TABLES.archiveMessages}, ${TABLES.objectMap}, ${TABLES.snapshots} CASCADE`
    );
    await db.query(
        `INSERT INTO ${TABLES.objectMap} (id, "guildLinkId", kind, "discordId", "fluxerId", state, "missingCount", "createdBySync", "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, 'thread', $2, $3, 'active', 0, true, now(), now())`,
        { bind: [GUILD_LINK, NEW, OLD] }
    );
    await db.query(
        `INSERT INTO ${TABLES.historyJobs} (id, "guildLinkId", kind, "discordId", "fluxerId", status, "createdAt", "updatedAt")
         VALUES ($1, $2, 'thread', $3, $4, 'done', now(), now())`,
        { bind: [JOB, GUILD_LINK, NEW, OLD] }
    );
    await db.query(
        `INSERT INTO ${TABLES.historyMessages} ("discordMessageId", "jobId", "discordAuthorId", "fluxerMessageId", "fluxerTargetId", "inThread", "webhookId", "createdAt")
         VALUES ($1, $2, '500', $3, $4, true, $5, now())`,
        { bind: [COPY_NEW, JOB, COPY_OLD, OLD, WEBHOOK] }
    );
    const raws: [string, object][] = [
        [
            COPY_NEW,
            {
                type: 19,
                message_reference: { message_id: NEW },
                reactions: [{ emoji: { id: null, name: '👍' }, count: 2 }],
            },
        ],
        [
            NEW,
            {
                type: 0,
                edited_timestamp: '2019-05-01T10:01:00+00:00',
                reactions: [],
            },
        ],
    ];
    for (const [id, raw] of raws) {
        await db.query(
            `INSERT INTO ${TABLES.archiveMessages} ("messageId", "channelId", "guildId", "authorId", "createdAt", raw, redacted, "fetchedAt")
             VALUES ($1, $2, '100', '500', now(), $3::jsonb, false, now())`,
            { bind: [id, NEW, JSON.stringify(raw)] }
        );
    }
}

async function rows(db: Sequelize, sql: string, bind: unknown[] = []) {
    return db.query<Record<string, unknown>>(sql, {
        bind,
        type: QueryTypes.SELECT,
    });
}

function applyRewrite(mode: 'threads' | 'messages') {
    const db = new URL(url ?? '');
    const connection = (prefix: string, name: string) => ({
        [prefix + '_NAME']: name,
        [prefix + '_HOST']: db.hostname,
        [prefix + '_PORT']: db.port || '5432',
        [prefix + '_USER']: decodeURIComponent(db.username),
        [prefix + '_PASS']: decodeURIComponent(db.password) || 'unused',
    });
    return spawnSync(
        process.execPath,
        [
            '--import',
            'tsx',
            'src/tools/historyRewrite.ts',
            ...(mode === 'threads' ? ['--threads'] : []),
            '--apply',
        ],
        {
            encoding: 'utf8',
            timeout: 30000,
            env: {
                PATH: process.env.PATH,
                BF_FLUXER_APP_ID: BOT,
                ...connection('BF_DB', BRIDGE),
                ...connection('BF_FLUXER_DB', FLUXER),
            },
        }
    );
}

describe('thread rewrite on Postgres', { skip: !url }, () => {
    let fluxer: Sequelize;
    let bridgeDb: Sequelize;

    before(async () => {
        fluxer = await freshDatabase(FLUXER);
        await fluxer.query(`CREATE TABLE fluxer_kv (
            table_name text NOT NULL, partition_key text COLLATE "C" NOT NULL,
            row_key text COLLATE "C" NOT NULL, row_data jsonb NOT NULL,
            expires_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
            sort_id bigint, PRIMARY KEY (table_name, row_key))`);
        bridgeDb = await freshDatabase(BRIDGE);
        const qi = bridgeDb.getQueryInterface();
        await qi.createTable('guild_links', {
            fluxerGuildId: { type: DataTypes.STRING },
            id: { type: DataTypes.UUID, primaryKey: true },
            createdAt: { type: DataTypes.DATE, allowNull: false },
        });
        await qi.createTable('channel_links', {
            guildLinkId: { type: DataTypes.UUID },
            fluxerChannelId: { type: DataTypes.STRING },
            fluxerWebhookId: { type: DataTypes.STRING },
            id: { type: DataTypes.UUID, primaryKey: true },
        });
        await qi.createTable('message_links', {
            id: { type: DataTypes.UUID, primaryKey: true },
        });
        await bridgeDb.query(
            `INSERT INTO guild_links (id, "createdAt","fluxerGuildId") VALUES ($1, now(),$2)`,
            { bind: [GUILD_LINK, GUILD] }
        );
        await bridgeDb.query(
            `INSERT INTO channel_links (id,"guildLinkId","fluxerChannelId","fluxerWebhookId") VALUES(gen_random_uuid(),$1,$2,$3)`,
            { bind: [GUILD_LINK, PARENT, WEBHOOK] }
        );
        await runModuleMigrations(bridgeDb, createRecordingLogger());
    });

    beforeEach(async () => {
        await seedFluxer(fluxer);
        await seedBridge(bridgeDb);
    });

    after(async () => {
        await fluxer.close();
        await bridgeDb.close();
    });

    const job = (apply: boolean, lost?: 'bridge' | 'fluxer') => {
        const bridge = new BridgeThreads(bridgeDb);
        const adapter = threadFluxer(fluxer, (t) => ({
            rows: <T extends object>(sql: string, bind: readonly unknown[]) =>
                fluxer.query<T>(sql, {
                    bind: [...bind],
                    type: QueryTypes.SELECT,
                    transaction: t,
                }),
            run: async (sql, bind) => {
                await fluxer.query(sql, {
                    bind: [...bind],
                    transaction: t,
                });
            },
        }));
        if (lost === 'bridge') {
            const record = bridge.recordThread.bind(bridge);
            bridge.recordThread = async (...args) => {
                await record(...args);
                throw new Error('Connection terminated unexpectedly');
            };
        }
        if (lost === 'fluxer') {
            const commit = adapter.transaction;
            adapter.transaction = async (work) => {
                await commit(work);
                throw new Error('Connection terminated unexpectedly');
            };
        }
        return new ThreadJob({
            bridge,
            fluxer: adapter,
            fresh: (side) =>
                new Sequelize(
                    databaseUrl(url ?? '', side === 'bridge' ? BRIDGE : FLUXER),
                    { logging: false }
                ),
            botUserId: BOT,
            apply,
            log: () => {},
            now: () => new Date('2026-11-27T12:00:00Z'),
        });
    };
    for (const side of ['bridge', 'fluxer'] as const) {
        it(
            'resolves a lost ' +
                side +
                ' commit acknowledgement against stored rows',
            async () => {
                const report = await job(true, side).run();
                assert.equal(report.stopped, true);
                assert.equal(report.uncertain, 0);
                assert.equal(report.moved, side === 'bridge' ? 0 : 1);
                const id = side === 'bridge' ? OLD : NEW;
                assert.deepEqual(
                    await rows(
                        bridgeDb,
                        `SELECT "fluxerId" AS id FROM ${TABLES.objectMap} WHERE kind='thread'`
                    ),
                    [{ id }]
                );
                assert.deepEqual(
                    await rows(
                        fluxer,
                        `SELECT row_data->'thread_id'->>'value' AS id FROM fluxer_kv WHERE table_name='thread_state'`
                    ),
                    [{ id }]
                );
            }
        );
    }

    async function addThread(oldId: string, target: string) {
        await kv(fluxer, 'thread_state', {
            thread_id: big(oldId),
            parent_id: big(PARENT),
            guild_id: big(GUILD),
        });
        await bridgeDb.query(
            `INSERT INTO ${TABLES.objectMap} (id,"guildLinkId",kind,"discordId","fluxerId",state,"missingCount","createdBySync","createdAt","updatedAt")
            VALUES(gen_random_uuid(),$1,'thread',$2,$3,'active',0,true,now(),now())`,
            { bind: [GUILD_LINK, target, oldId] }
        );
    }

    const first = '1575348674089713662';
    const firstTarget = idAt('2017-01-01T00:00:00Z');
    const blocked = '1575348674089713663';
    const target = idAt('2018-01-01T00:00:00Z');
    const override = {
        muted: true,
        collapsed: false,
        message_notifications: null,
        mute_config: null,
        unread_badges: null,
    };
    const entries = (id: string) => [
        [big(blocked), override],
        [big(target), override],
        [big(id), override],
    ];

    it('previews and applies the same threads across a blocked move', async () => {
        await addThread(first, firstTarget);
        await addThread(blocked, target);
        await kv(fluxer, 'user_guild_settings', {
            user_id: big(USER),
            guild_id: big(GUILD),
            channel_overrides: { __fluxer_type: 'map', value: entries(OLD) },
        });
        const dry = await job(false).run();
        assert.equal(dry.movable, 2);
        assert.deepEqual(dry.skipped, { 'Channel override already exists': 1 });
        await Promise.all([bridgeDb.close(), fluxer.close()]);
        const result = applyRewrite('threads');
        bridgeDb = new Sequelize(databaseUrl(url ?? '', BRIDGE), {
            logging: false,
        });
        fluxer = new Sequelize(databaseUrl(url ?? '', FLUXER), {
            logging: false,
        });
        assert.equal(result.status, 1);
        assert.match(
            result.stdout,
            new RegExp(blocked + '.*Channel override already exists')
        );
        assert.match(result.stdout, /"movable": 2/);
        assert.match(result.stdout, /"moved": 2/);
        assert.match(
            result.stderr,
            new RegExp('OLD_THREAD_IDS ' + first + ',' + OLD)
        );
        const settings = await rows(
            fluxer,
            `SELECT row_data->'channel_overrides'->'value' AS entries FROM fluxer_kv WHERE table_name='user_guild_settings'`
        );
        assert.deepEqual(settings, [{ entries: entries(NEW) }]);
        const states = await rows(
            fluxer,
            `SELECT row_data->'thread_id'->>'value' AS id FROM fluxer_kv WHERE table_name='thread_state'`
        );
        assert.deepEqual(
            new Set(states.map((r) => r.id)),
            new Set([firstTarget, blocked, NEW])
        );
    });

    it('rolls back deleted rows and excludes files on a write-only failure', async () => {
        await fluxer.query(
            `ALTER TABLE fluxer_kv ADD CONSTRAINT reject_move CHECK (table_name <> 'thread_state' OR row_data->'thread_id'->>'value' <> '${NEW}')`
        );
        try {
            const snapshot = () =>
                rows(
                    fluxer,
                    'SELECT * FROM fluxer_kv ORDER BY table_name,row_key'
                );
            const before = await snapshot();
            const apply = job(true);
            const report = await apply.run();
            assert.equal(report.movable, 1);
            assert.equal(report.moved, 0);
            assert.equal(report.messages, 0);
            assert.deepEqual(apply.fileMoves, []);
            assert.equal(Object.keys(report.skipped).length, 1);
            assert.deepEqual(await snapshot(), before);
            assert.equal((await job(false).run()).movable, 1);
        } finally {
            await fluxer.query(
                'ALTER TABLE fluxer_kv DROP CONSTRAINT reject_move'
            );
        }
    });

    it('rolls back Fluxer when recording the bridge move fails', async () => {
        await bridgeDb.query(
            `ALTER TABLE ${TABLES.objectMap} ADD CONSTRAINT reject_mapping CHECK ("fluxerId" <> '${NEW}')`
        );
        try {
            const snapshot = () =>
                rows(
                    fluxer,
                    'SELECT * FROM fluxer_kv ORDER BY table_name,row_key'
                );
            const before = await snapshot();
            const report = await job(true).run();
            assert.equal(report.moved, 0);
            assert.equal(Object.keys(report.skipped).length, 1);
            assert.deepEqual(await snapshot(), before);
            assert.equal((await job(false).run()).copies, 1);
        } finally {
            await bridgeDb.query(
                `ALTER TABLE ${TABLES.objectMap} DROP CONSTRAINT reject_mapping`
            );
        }
    });

    it('restores the original bridge records after a deferred Fluxer commit failure', async () => {
        await bridgeDb.query(
            `UPDATE ${TABLES.historyMessages} SET "contentHash"='previous'`
        );
        await bridgeDb.query(
            `INSERT INTO ${TABLES.threadMessages} ("guildLinkId","discordThreadId","fluxerThreadId","discordMessageId","fluxerMessageId","createdAt") VALUES ($1,$2,$3,$4,$5,now())`,
            { bind: [GUILD_LINK, NEW, OLD, COPY_NEW, COPY_OLD] }
        );
        const snapshot = () =>
            Promise.all(
                [
                    TABLES.historyMessages,
                    TABLES.objectMap,
                    TABLES.historyJobs,
                    TABLES.threadMessages,
                ].map((table) => rows(bridgeDb, `SELECT * FROM ${table}`))
            );
        const before = await snapshot();
        await fluxer.query(`CREATE FUNCTION reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit rejected'; END $$;
            CREATE CONSTRAINT TRIGGER reject_commit AFTER INSERT ON fluxer_kv DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_commit()`);
        try {
            const report = await job(true).run();
            assert.equal(report.reversalFailures, 0);
            assert.equal(report.skipped['commit rejected'], 1);
            assert.deepEqual(await snapshot(), before);
            assert.equal((await job(false).run()).movable, 1);
        } finally {
            await fluxer.query(
                'DROP TRIGGER reject_commit ON fluxer_kv; DROP FUNCTION reject_commit()'
            );
        }
    });

    for (const mode of ['threads', 'messages'] as const) {
        it('refuses to apply ' + mode + ' with poll expiries', async () => {
            await fluxer.query(
                `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data)
                 VALUES ('poll_expiries', 'p', 'a', '{}')`
            );
            const result = applyRewrite(mode);
            assert.equal(result.status, 1);
            assert.match(result.stderr, /poll_expiries/);
        });
    }

    it('detects newer records before moving IDs but permits bucket maintenance', async () => {
        const move = parseRewrite(['--threads', '--apply']);
        assert.equal(await checkFluxerLayout(fluxer, move), null);
        await fluxer.query(
            `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data)
             VALUES ('message_poll_votes', 'p', 'a', '{}'),
                    ('message_poll_votes', 'p', 'b', '{}'),
                    ('replies_by_referenced_message', 'p', 'c', '{}')`
        );
        await assert.rejects(
            checkFluxerLayout(fluxer, move),
            /message_poll_votes/
        );
        const warning = await checkFluxerLayout(fluxer, parseRewrite([]));
        assert.match(warning ?? '', /replies_by_referenced_message/);
        assert.equal(warning?.match(/message_poll_votes/g)?.length, 1);
        const buckets = parseRewrite(['--buckets', '--apply']);
        assert.equal(await checkFluxerLayout(fluxer, buckets), null);
    });

    it('refuses unknown Fluxer layouts', async () => {
        await checkFluxerLayout(fluxer, parseRewrite([]));
        await assert.rejects(
            checkFluxerLayout(bridgeDb, parseRewrite([])),
            /Unsupported Fluxer/
        );
        await fluxer.query('ALTER TABLE fluxer_kv ADD COLUMN unexpected text');
        try {
            await assert.rejects(
                checkFluxerLayout(fluxer, parseRewrite([])),
                /Unsupported Fluxer/
            );
        } finally {
            await fluxer.query('ALTER TABLE fluxer_kv DROP COLUMN unexpected');
        }
    });

    it('plans the move and the file copies without writing', async () => {
        const dry = job(false);
        const report = await dry.run();
        assert.deepEqual(
            [report.threads, report.moved, report.copies, report.messages],
            [1, 0, 1, 3]
        );
        assert.deepEqual(dry.fileMoves, [
            {
                from: `attachments/${OLD}/1575000000000000008/a.png`,
                to: `attachments/${NEW}/1575000000000000008/a.png`,
            },
        ]);
        const left = await rows(
            fluxer,
            `SELECT 1 FROM fluxer_kv WHERE table_name = 'thread_state' AND row_data->'thread_id'->>'value' = $1`,
            [OLD]
        );
        assert.equal(left.length, 1);
    });

    it('moves the thread, its messages and every row that names it', async () => {
        const report = await job(true).run();
        assert.deepEqual(
            [report.moved, report.nativeReplies, report.edited, report.undated],
            [1, 1, 1, 0]
        );

        const stale = await rows(
            fluxer,
            `SELECT table_name FROM fluxer_kv WHERE row_data::text LIKE $1`,
            [`%"${OLD}"%`]
        );
        assert.deepEqual(
            stale.map((r) => r.table_name).sort(),
            ['messages'],
            'only the parent message whose own ID equals OLD'
        );

        const [channel] = await rows(
            fluxer,
            `SELECT row_data FROM fluxer_kv WHERE table_name = 'channels' AND row_data->'channel_id'->>'value' = $1`,
            [NEW]
        );
        const data = channel?.row_data as Record<
            string,
            { value?: string } | null
        >;
        assert.equal(data.owner_id?.value, BOT);
        assert.equal(data.last_message_id?.value, PIN_MSG);
        assert.equal(data.indexed_at, null);

        const msgs = await rows(
            fluxer,
            `SELECT row_data->'message_id'->>'value' AS id, row_data->>'content' AS content, sort_id::text AS sort, row_data->'message_reference'->'message_id'->>'value' AS ref, jsonb_array_length(COALESCE(row_data->'embeds','[]')) AS embeds FROM fluxer_kv WHERE table_name = 'messages' AND row_data->'channel_id'->>'value' = $1 ORDER BY sort_id`,
            [NEW]
        );
        assert.deepEqual(msgs, [
            { id: NEW, content: 'post body', sort: NEW, ref: null, embeds: 0 },
            {
                id: COPY_NEW,
                content: 'reply',
                sort: COPY_NEW,
                ref: NEW,
                embeds: 0,
            },
            { id: PIN_MSG, content: '', sort: PIN_MSG, ref: null, embeds: 0 },
        ]);

        const state = await rows(
            fluxer,
            `SELECT (row_data->>'created_bucket')::int AS created, row_data->'last_message_id'->>'value' AS last FROM fluxer_kv WHERE table_name = 'channel_state'`
        );
        assert.deepEqual(state, [{ created: bucketOf(NEW), last: PIN_MSG }]);
        const buckets = await rows(
            fluxer,
            `SELECT (row_data->>'bucket')::int AS b FROM fluxer_kv WHERE table_name = 'channel_message_buckets' ORDER BY 1`
        );
        assert.deepEqual(
            buckets.map((b) => b.b),
            [
                ...new Set([
                    bucketOf(NEW),
                    bucketOf(COPY_NEW),
                    bucketOf(PIN_MSG),
                ]),
            ].sort((a, b) => a - b)
        );

        const reactions = await rows(
            fluxer,
            `SELECT row_data->>'emoji_name' AS e, row_data->'message_id'->>'value' AS m FROM fluxer_kv WHERE table_name = 'message_reactions' ORDER BY 1`
        );
        assert.deepEqual(reactions, [
            { e: '🎉', m: COPY_NEW },
            { e: '👍', m: COPY_NEW },
        ]);
        for (const table of [
            'channel_pins',
            'attachment_lookup',
            'attachment_decay_by_id',
            'read_states',
        ]) {
            const [row] = await rows(
                fluxer,
                `SELECT row_data->'channel_id'->>'value' AS c, row_data->'message_id'->>'value' AS m FROM fluxer_kv WHERE table_name = $1`,
                [table]
            );
            assert.deepEqual(row, { c: NEW, m: COPY_NEW }, table);
        }
        const [parentRef] = await rows(
            fluxer,
            `SELECT row_data->'message_reference'->'channel_id'->>'value' AS c FROM fluxer_kv WHERE table_name = 'messages' AND (row_data->>'type')::int = 18`
        );
        assert.equal(parentRef?.c, NEW);
        const [search] = await rows(
            fluxer,
            `SELECT row_data ? 'search_backfilled_at' AS has FROM fluxer_kv WHERE table_name = 'guild_thread_state'`
        );
        assert.equal(search?.has, false);

        const [map] = await rows(
            bridgeDb,
            `SELECT "fluxerId" FROM ${TABLES.objectMap} WHERE kind = 'thread'`
        );
        assert.equal(map?.fluxerId, NEW);
        const [copy] = await rows(
            bridgeDb,
            `SELECT "fluxerMessageId", "fluxerTargetId", native, "nativeReply" FROM ${TABLES.historyMessages}`
        );
        assert.deepEqual(copy, {
            fluxerMessageId: COPY_NEW,
            fluxerTargetId: NEW,
            native: true,
            nativeReply: true,
        });
    });

    it('leaves unrelated guild search state intact', async () => {
        await kv(fluxer, 'guild_thread_state', {
            guild_id: big('888'),
            search_backfilled_at: date('2026-10-26T17:40:43.534Z'),
        });
        await job(true).run();
        const remaining = await rows(
            fluxer,
            `SELECT row_data->'guild_id'->>'value' AS id FROM fluxer_kv WHERE table_name='guild_thread_state' AND row_data ? 'search_backfilled_at'`
        );
        assert.deepEqual(remaining, [{ id: '888' }]);
    });
    it('excludes adopted threads', async () => {
        await bridgeDb.query(
            `UPDATE ${TABLES.objectMap} SET "createdBySync"=false`
        );
        assert.equal((await job(true).run()).threads, 0);
    });
    it('rejects a copy whose stored webhook changed', async () => {
        await bridgeDb.query(
            `UPDATE ${TABLES.historyMessages} SET "webhookId"='123'`
        );
        assert.deepEqual((await job(true).run()).skipped, {
            'Unverified thread copy': 1,
        });
    });

    it('finds nothing left to move on a second run', async () => {
        await job(true).run();
        const again = await job(true).run();
        assert.equal(again.threads, 0);
    });
});

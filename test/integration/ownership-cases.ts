import { TABLES as T } from '../../src/core/db/schema';
import { OwnershipStore } from '../../src/modules/name-sync/ownershipStore';
import {
    ownershipPass,
    OwnershipLockLog,
} from '../../src/modules/name-sync/ownership';
import { createRecordingLogger } from '../support/fakes';

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';

// Independent of bridge keys. Tables.ts, PostgresKvQueryExecutor.keyFromColumns.
const tag = (value: string) => ({ __fluxer_type: 'bigint', value });
const key = (...parts: unknown[]) =>
    parts.map((p) => JSON.stringify(p)).join('\u001f');
const msg = '1565044763378319361';
const native = '1565044763378319362';
const bot = '1564000000000000004';
const guild = tag('100');
const user = tag('801');
const hook = tag('807');
const channel = tag('802');
const bucket = Number((BigInt(msg) >> BigInt(22)) / BigInt(864000000));
const part = key(channel, bucket);
const request =
    'SELECT * FROM bananafederation.give_messages_to_member($1,$2,$3::text[],$4::text[],$5)';
const defaults = ['100', '801', ['802'], [msg], true];
function fixture(db: Sequelize, transaction: Transaction) {
    const query = (sql: string, bind: unknown[] = []) =>
        db.query<Record<string, unknown>>(sql, {
            transaction,
            bind,
            type: QueryTypes.SELECT,
        });
    const insert = (
        table: string,
        k: string,
        data: object,
        partition = k,
        sort: string | null = null
    ) =>
        query(
            `INSERT INTO fluxer_kv(table_name,row_key,row_data,partition_key,sort_id) VALUES ($1,$2,$3::jsonb,$4,$5)`,
            [table, k, JSON.stringify(data), partition, sort]
        );
    const snapshot = () =>
        query('SELECT * FROM fluxer_kv ORDER BY table_name,row_key');
    return {
        query,
        insert,
        snapshot,
        call: (args: unknown[] = defaults) => query(request, args),
    };
}
type Fixture = ReturnType<typeof fixture>;
async function seed({ insert }: Fixture) {
    for (const id of ['801', '803', '804', '805', bot]) {
        const u = tag(id);
        await insert('users', key(u), {
            user_id: u,
            bot: id === '803',
            system: id === '804',
        });
        if (id !== '805')
            await insert('guild_members', key(guild, u), {
                guild_id: guild,
                user_id: u,
            });
    }
    await insert('channels', key(channel, false), {
        channel_id: channel,
        guild_id: guild,
        soft_deleted: false,
        type: 11,
        parent_id: tag('809'),
    });
    await insert('webhooks', key(hook, 'fixture'), {
        webhook_id: hook,
        webhook_token: 'fixture',
        creator_id: tag(bot),
        guild_id: guild,
    });
    await seedMessages(insert);
}
async function seedMessages(insert: Fixture['insert']) {
    const common = {
        channel_id: channel,
        bucket,
        content: 'fixture',
        type: 0,
        flags: 0,
        version: 1,
    };
    await insert(
        'messages',
        key(channel, bucket, tag(msg)),
        {
            ...common,
            message_id: tag(msg),
            webhook_id: hook,
            webhook_name: 'fixture',
            webhook_avatar_hash: 'fixture',
        },
        part,
        msg
    );
    await insert(
        'messages',
        key(channel, bucket, tag(native)),
        { ...common, message_id: tag(native), author_id: user },
        part,
        native
    );
    await insert('messages_by_author_id_v2', key(user, tag(native)), {
        author_id: user,
        message_id: tag(native),
        channel_id: channel,
    });
}
async function isolated(db: Sequelize, work: (f: Fixture) => Promise<void>) {
    const transaction = await db.transaction();
    try {
        const f = fixture(db, transaction);
        await seed(f);
        await work(f);
    } finally {
        await transaction.rollback();
    }
}

async function shape(f: Fixture) {
    const read = async () =>
        (
            await f.query(
                'SELECT partition_key,row_key,sort_id,expires_at,row_data FROM fluxer_kv WHERE sort_id=$1',
                [msg]
            )
        )[0];
    const before = await read();
    assert.deepEqual(await f.call([...defaults.slice(0, 4), false]), [
        { message_id: msg, outcome: 'eligible' },
    ]);
    assert.deepEqual(await read(), before);
    await f.query('SET LOCAL ROLE bananafederation_bridge');
    assert.deepEqual(await f.call(), [{ message_id: msg, outcome: 'given' }]);
    await f.query('RESET ROLE');
    assert.deepEqual(await read(), {
        ...before,
        row_data: { ...Object(before.row_data), author_id: user },
    });
    const indices = await f.query(
        "SELECT partition_key,row_key,sort_id,expires_at,row_data FROM fluxer_kv WHERE table_name='messages_by_author_id_v2' ORDER BY row_key"
    );
    assert.deepEqual(
        indices,
        [msg, native].map((id) => ({
            partition_key: key(user, tag(id)),
            row_key: key(user, tag(id)),
            sort_id: null,
            expires_at: null,
            row_data: {
                author_id: user,
                message_id: tag(id),
                channel_id: channel,
            },
        }))
    );
    await f.query(
        "DELETE FROM fluxer_kv WHERE table_name='messages_by_author_id_v2' AND row_key=$1",
        [key(user, tag(msg))]
    );
    assert.deepEqual(await f.call(), [{ message_id: msg, outcome: 'already' }]);
    assert.equal(
        (
            await f.query(
                "SELECT 1 FROM fluxer_kv WHERE table_name='messages_by_author_id_v2'"
            )
        ).length,
        2
    );
}

export function ownershipCases(db: () => Sequelize) {
    const check = (name: string, work: (f: Fixture) => Promise<void>) =>
        it(name, () => isolated(db(), work));
    check(
        'gives a thread copy the native author shape and repairs the index',
        shape
    );
    check('refuses expired messages', async (f) => {
        await f.query(
            "UPDATE fluxer_kv SET expires_at=now()-interval '1 day' WHERE table_name='messages'"
        );
        const before = await f.snapshot();
        assert.deepEqual(await f.call(), []);
        assert.deepEqual(await f.snapshot(), before);
    });
    check('preview leaves both tables unchanged', async (f) => {
        // FOR UPDATE marks even an unchanged fresh tuple with a locking xmax.
        const locks = () =>
            f.query(
                "SELECT xmax::text AS marker FROM fluxer_kv WHERE table_name='messages' AND sort_id=$1",
                [msg]
            );
        const initial = await locks();
        const before = await f.snapshot();
        assert.deepEqual(await f.call([...defaults.slice(0, 4), false]), [
            { message_id: msg, outcome: 'eligible' },
        ]);
        assert.deepEqual(await f.snapshot(), before);
        assert.deepEqual(await locks(), initial);
    });
    for (const [name, index, value, reason] of [
        ['unregistered guild', 0, '999', /Guild not registered/],
        ['invalid guild', 0, null, /Invalid ownership request/],
        ['invalid user', 1, '-1', /Invalid ownership request/],
        ['nonmember', 1, '805', /Invalid ownership target/],
        ['bridge bot', 1, bot, /Invalid ownership target/],
        ['bot user', 1, '803', /Invalid ownership target/],
        ['system user', 1, '804', /Invalid ownership target/],
        ['missing user', 1, '899', /Invalid ownership target/],
        ['unequal lengths', 2, [], /Invalid ownership request/],
        ['null array', 3, null, /Invalid ownership request/],
        ['501 pairs', 3, Array(501).fill(msg), /Invalid ownership request/],
    ] as const)
        check('raises for ' + name, async (f) => {
            const args: unknown[] = [...defaults];
            args[index] = value;
            if (name === '501 pairs') args[2] = Array(501).fill('802');
            await assert.rejects(f.call(args), reason);
        });
    check('denies an unrelated role with schema usage', async (f) => {
        await f.query('CREATE ROLE ownership_test_denied NOLOGIN');
        await f.query(
            'GRANT USAGE ON SCHEMA bananafederation TO ownership_test_denied'
        );
        await f.query('SET LOCAL ROLE ownership_test_denied');
        await assert.rejects(f.call(), /permission denied for function/);
    });
    refusalCases(check);
}
const refusals = [
    ['native author', '802', native, '', {}],
    ['another member', '802', msg, 'messages', { author_id: tag('805') }],
    ['other guild channel', '802', msg, 'channels', { guild_id: tag('999') }],
    ['other guild webhook', '802', msg, 'webhooks', { guild_id: tag('999') }],
    ['other creator', '802', msg, 'webhooks', { creator_id: user }],
    ['forged channel', '809', msg, '', {}],
    [
        'wrong stored channel',
        '802',
        msg,
        'messages',
        { channel_id: tag('809') },
    ],
    ['wrong stored message', '802', msg, 'messages', { message_id: tag('1') }],
    ['soft-deleted channel', '802', msg, 'channels', { soft_deleted: true }],
    ['int64 overflow', '802', '9223372036854775808', '', {}],
    ['invalid element', 'bad', msg, '', {}],
    ['missing message', '802', '123', '', {}],
] as const;
function refusalCases(
    check: (name: string, work: (f: Fixture) => Promise<void>) => unknown
) {
    for (const [name, ch, id, table, patch] of refusals)
        check('refuses ' + name, async (f) => {
            if (table)
                await f.query(
                    'UPDATE fluxer_kv SET row_data=row_data||$2::jsonb WHERE table_name=$1',
                    [table, JSON.stringify(patch)]
                );
            if (name === 'soft-deleted channel')
                await f.query(
                    "UPDATE fluxer_kv SET partition_key=$1,row_key=$1 WHERE table_name='channels'",
                    [key(channel, true)]
                );
            const before = await f.snapshot();
            assert.deepEqual(
                await f.call(['100', '801', [ch], [id], true]),
                []
            );
            assert.deepEqual(await f.snapshot(), before);
        });
}

async function seedBridge(db: Sequelize, link: string) {
    await db.query(
        `INSERT INTO ${T.identityLinks} ("discordUserId","fluxerUserId","linkedAt") VALUES ('500','801',now())`
    );
    await db.query(`INSERT INTO ${T.archiveMessages} ("messageId","channelId","guildId","authorId","createdAt",raw,redacted,"fetchedAt")
 VALUES ('114','15','100','500',now(),'{}',false,now()),('15','15','100','500',now(),'{}',false,now()),
 ('17','17','100','500',now(),'{}',false,now()),
 ('18','18','100','500',now(),'{}',false,now()),
 ('16','200','100','500',now(),'{"webhook_id":"9"}',false,now())`);
    await db.query(`INSERT INTO message_links (id,"guildLinkId","channelLinkId","discordMessageId","fluxerMessageId","createdAt")
 SELECT gen_random_uuid(),"guildLinkId","channelLinkId",'16','1016',now() FROM message_links WHERE "discordMessageId"='13'`);
    // The live copy conflicts with a starter in another channel.
    await db.query(`INSERT INTO message_links (id,"guildLinkId","channelLinkId","discordMessageId","fluxerMessageId","createdAt")
 SELECT gen_random_uuid(),"guildLinkId","channelLinkId",'17','1017',now() FROM message_links WHERE "discordMessageId"='13'`);
    await db.query(
        `INSERT INTO ${T.threadMessages} ("guildLinkId","discordThreadId","fluxerThreadId","discordMessageId","fluxerMessageId","createdAt")
 VALUES ($1,'15','1015','114','1014',now())`,
        { bind: [link] }
    );
    await db.query(
        `INSERT INTO ${T.objectMap} (id,"guildLinkId",kind,"discordId","fluxerId",state,"createdBySync","createdAt","updatedAt")
 VALUES(gen_random_uuid(),$1,'thread','15','1015','active',true,now(),now()),
 (gen_random_uuid(),$1,'thread','17','1017','active',true,now(),now()),
 (gen_random_uuid(),$1,'thread','18','1018','active',false,now(),now())`,
        { bind: [link] }
    );
}

export async function ownershipLifecycle(db: Sequelize, id: string) {
    await seedBridge(db, id);
    const link = { id, discordGuildId: '100', fluxerGuildId: '100' };
    const store = new OwnershipStore(db);
    await store.seed(id);
    const later = new Date(Date.now() + 660000);
    await verifyCandidates(db, store, id, later);
    await db.query(
        `INSERT INTO ${T.identityLinks} ("discordUserId","fluxerUserId","linkedAt") VALUES ('500','806',now())`
    );
    await ownershipPass(
        store,
        {
            async giveToMember() {
                return [];
            },
        },
        link,
        true,
        createRecordingLogger(),
        later,
        new OwnershipLockLog(Date.now)
    );
    const restart = new OwnershipStore(db);
    const [next] = await restart.due(id);
    assert.equal(next.fluxerUserId, '806');
    assert.deepEqual(await restart.copies(id, next, true, later), []);
    const [rows] = await db.query(
        `SELECT refused,status FROM ${T.ownershipJobs} WHERE "guildLinkId"=$1`,
        { bind: [id] }
    );
    assert.deepEqual(rows, [{ refused: 5, status: 'done' }]);
}

async function verifyCandidates(
    db: Sequelize,
    store: OwnershipStore,
    id: string,
    later: Date
) {
    const [job] = await store.due(id);
    assert.deepEqual(await store.copies(id, job, true, new Date()), []);

    const copies = await store.copies(id, job, true, later);
    assert.deepEqual(
        copies.map((c) => [c.messageId, c.channelId]),
        [
            ['1011', '300'],
            ['1012', '300'],
            ['1013', '300'],
            ['1014', '1015'],
            ['1015', '1015'],
        ]
    );
    await db.query(
        `INSERT INTO ${T.historyOptOuts} ("discordUserId","createdAt") VALUES ('500',now())`
    );
    assert.deepEqual(await store.due(id), []);
    await db.query(
        `DELETE FROM ${T.historyOptOuts} WHERE "discordUserId"='500'`
    );
    await store.run(id, job, async () => {
        await db.transaction(async (transaction) => {
            await db.query("SET LOCAL lock_timeout='250ms'", { transaction });
            await db.query(
                `DELETE FROM ${T.identityLinks} WHERE "discordUserId"='500'`,
                { transaction }
            );
        });
        return {
            apply: true,
            more: false,
            eligible: 0,
            given: 1,
            already: 0,
            refused: 0,
            after: null,
            outcomes: [{ id: '9000', outcome: 'given' }],
        };
    });
    assert.deepEqual(await store.due(id), []);
    const [ledger] = await db.query(
        `SELECT outcome FROM ${T.ownershipCopies} WHERE "fluxerMessageId"='9000'`
    );
    assert.deepEqual(ledger, [{ outcome: 'given' }]);
    assert.equal(await store.run(id, job, async () => assert.fail()), null);
}

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { QueryTypes, UniqueConstraintError, type Sequelize } from 'sequelize';
import * as channelIndex from '../../src/core/db/migrations/00004-message-link-channel-index';
import { LinkService } from '../../src/modules/links/LinkService';
import { prepareDatabase } from './prepareDatabase';

const url = process.env.BF_TEST_POSTGRES_URL;
const it = url ? test : test.skip;
let dir: string;
let db: Sequelize;
let links: LinkService;
let channels: import('../../src/modules/links/db/sequelizerepos/SequelizeChannelLinkRepository').SequelizeChannelLinkRepository;
let messages: import('../../src/modules/links/db/sequelizerepos/SequelizeMessageLinkRepository').SequelizeMessageLinkRepository;

before(async () => {
    if (!url) return;
    dir = await mkdtemp(join(tmpdir(), 'link-removal-'));
    process.env.BF_CONFIG_PATH = dir;
    await prepareDatabase(url, 'links');
    process.env.BF_DISCORD_TOKEN = 'fixture';
    process.env.BF_FLUXER_TOKEN = 'fixture';
    db = (await import('../../src/core/db/sequelize')).default;
    const { default: runner } = await import('../../src/core/db/migrator');
    await runner.up({ to: '00003-relay-recovery.js' });
    const { SequelizeGuildLinkRepository } =
        await import('../../src/modules/links/db/sequelizerepos/SequelizeGuildLinkRepository');
    const { SequelizeChannelLinkRepository } =
        await import('../../src/modules/links/db/sequelizerepos/SequelizeChannelLinkRepository');
    const { SequelizeMessageLinkRepository } =
        await import('../../src/modules/links/db/sequelizerepos/SequelizeMessageLinkRepository');
    channels = new SequelizeChannelLinkRepository();
    messages = new SequelizeMessageLinkRepository();
    links = new LinkService(
        new SequelizeGuildLinkRepository(),
        channels,
        messages,
        db
    );
});

after(async () => {
    await db?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
});

function pair(guildLinkId: string, key: string) {
    return {
        guildLinkId,
        discordChannelId: 'dc' + key,
        fluxerChannelId: 'fc' + key,
        discordWebhookId: 'dh' + key,
        discordWebhookToken: 'fixture',
        fluxerWebhookId: 'fh' + key,
        fluxerWebhookToken: 'fixture',
    };
}

async function bridge(key: string) {
    const guild = await links.createGuildLink('dg' + key, 'fg' + key);
    const channel = await links.createChannelLink(pair(guild.id, key));
    const discordMessageId = 'dm' + key;
    await links.createMessageLink({
        guildLinkId: guild.id,
        channelLinkId: channel.id,
        discordMessageId,
        fluxerMessageId: 'fm' + key,
    });
    const message =
        await links.getMessageLinkByDiscordMessageId(discordMessageId);
    assert.ok(message);
    return { guild, channel, message };
}

async function checkRows(
    rows: Awaited<ReturnType<typeof bridge>>,
    present: boolean
) {
    const { guild, channel, message } = rows;
    assert.deepEqual(
        await links.getGuildLinkById(guild.id),
        present ? guild : null
    );
    assert.deepEqual(
        await links.getChannelLinkById(channel.id),
        present ? channel : null
    );
    assert.deepEqual(
        await messages.getMessageLinkById(message.id),
        present ? message : null
    );
}

it('guild removal deletes its channels and messages and preserves another bridge', async () => {
    const first = await bridge('a');
    const other = await bridge('b');
    await links.removeGuildLinkFromDiscord(
        first.guild.discordGuildId,
        first.guild.id
    );
    await checkRows(first, false);
    await checkRows(other, true);
});

it('a failure after channel deletion rolls back every row', async (t) => {
    const rows = await bridge('rollback');
    const remove = channels.deleteByGuildLinkId.bind(channels);
    t.mock.method(
        channels,
        'deleteByGuildLinkId',
        async (...args: Parameters<typeof remove>) => {
            assert.ok(args[1]);
            await remove(...args);
            throw new Error('injected failure');
        }
    );
    await assert.rejects(
        links.removeGuildLinkFromFluxer(rows.guild.fluxerGuildId),
        /injected failure/
    );
    await checkRows(rows, true);
});

function gate() {
    let open!: () => void;
    const ready = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { open, ready };
}

// A fresh observer query sees a real lock wait, even on a slow runner.
async function waitForCreator() {
    for (let attempt = 0; attempt < 500; attempt++) {
        const rows = await db.query(
            'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0',
            { type: QueryTypes.SELECT }
        );
        if (rows.length) return;
    }
    assert.fail('Channel creation did not wait for guild removal');
}

it(
    'creation waits for guild removal and fails after commit',
    { timeout: 20000 },
    async (t) => {
        const { guild } = await bridge('race');
        const locked = gate();
        const release = gate();
        const remove = messages.deleteByGuildLinkId.bind(messages);
        t.mock.method(
            messages,
            'deleteByGuildLinkId',
            async (...args: Parameters<typeof remove>) => {
                locked.open();
                await release.ready;
                await remove(...args);
            }
        );
        const removal = links.removeGuildLinkFromDiscord(guild.discordGuildId);
        await Promise.race([
            locked.ready,
            removal.then(() => assert.fail('Missing removal barrier')),
        ]);
        const data = pair(guild.id, 'late');
        const creation = Promise.allSettled([links.createChannelLink(data)]);
        try {
            await waitForCreator();
        } finally {
            release.open();
            await Promise.all([removal, creation]);
        }
        const [result] = await creation;
        assert.equal(result.status, 'rejected');
        assert.match(result.reason.message, /^Guild not linked$/);
        assert.equal(
            await links.getChannelLinkByDiscordChannelId(data.discordChannelId),
            null
        );
    }
);

it('only one concurrent creation for the same channel succeeds', async () => {
    const guild = await links.createGuildLink('dgduplicate', 'fgduplicate');
    const data = pair(guild.id, 'duplicate');
    const results = await Promise.allSettled([
        links.createChannelLink(data),
        links.createChannelLink(data),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await channels.findAllByGuild(guild.id)).length, 1);
});

for (const platform of ['Discord', 'Fluxer'] as const) {
    it(
        'only one competing acceptance can claim the same ' +
            platform +
            ' guild',
        async () => {
            const discord = platform === 'Discord';
            const first = discord ? ['701', '702'] : ['801', '802'];
            const second = discord ? ['701', '703'] : ['803', '802'];
            const results = await Promise.allSettled(
                [first, second].map(([d, f]) => links.createGuildLink(d, f))
            );
            assert.equal(
                results.filter((result) => result.status === 'fulfilled')
                    .length,
                1
            );
            const saved = discord
                ? await links.getGuildLinkForDiscordGuild(first[0])
                : await links.getGuildLinkForFluxerGuild(first[1]);
            assert.ok(saved);
            const winner = results[0].status === 'fulfilled' ? first : second;
            assert.deepEqual(
                [saved.discordGuildId, saved.fluxerGuildId],
                winner
            );
        }
    );
}

async function channelIndexOid() {
    const rows = await db.query<{ oid: number }>(
        `
        SELECT indexrelid AS oid FROM pg_index
        WHERE indrelid = 'message_links'::regclass
          AND indexrelid = to_regclass('message_links_channel_link_id')
          AND indisvalid AND indnkeyatts = 1
          AND pg_get_indexdef(indexrelid, 1, true) = '"channelLinkId"'
    `,
        { type: QueryTypes.SELECT }
    );
    return rows[0]?.oid;
}

it('adds the channel index after relay recovery and preserves it on replay', async () => {
    const { default: runner } = await import('../../src/core/db/migrator');
    const name = '00004-message-link-channel-index.js';
    assert.equal(await channelIndexOid(), undefined);
    assert.deepEqual(
        (await runner.up({ to: name })).map((m) => m.name),
        [name]
    );
    const oid = await channelIndexOid();
    assert.ok(oid);
    await channelIndex.up({ context: db.getQueryInterface(), name });
    assert.equal(await channelIndexOid(), oid);
    await runner.down({ step: 1 });
    assert.equal(await channelIndexOid(), undefined);
    await runner.up({ to: name });
    assert.ok(await channelIndexOid());
});

function indexParams() {
    return {
        context: db.getQueryInterface(),
        name: '00004-message-link-channel-index.js',
    };
}

it('repairs an invalid concurrent index left by a failed unique build', async (t) => {
    const params = indexParams();
    await channelIndex.down(params);
    t.after(async () => {
        await channelIndex.down(params);
        await channelIndex.up(params);
    });
    const { guild, channel, message } = await bridge('index');
    await links.createMessageLink({
        guildLinkId: guild.id,
        channelLinkId: channel.id,
        discordMessageId: 'duplicate-index',
        fluxerMessageId: 'duplicate-index',
    });
    await assert.rejects(
        db.query(
            'CREATE UNIQUE INDEX CONCURRENTLY message_links_channel_link_id ON message_links ("channelLinkId")'
        ),
        UniqueConstraintError
    );
    await messages.deleteMessageLink(message.id);
    assert.deepEqual(
        await db.query(
            "SELECT indisvalid FROM pg_index WHERE indexrelid = 'message_links_channel_link_id'::regclass",
            { type: QueryTypes.SELECT }
        ),
        [{ indisvalid: false }]
    );
    await channelIndex.up(params);
    assert.ok(await channelIndexOid());
});

it('refuses a same-named index on another column without dropping it', async (t) => {
    const params = indexParams();
    await channelIndex.down(params);
    t.after(async () => {
        await db.query('DROP INDEX IF EXISTS message_links_channel_link_id');
        await channelIndex.up(params);
    });
    await db.query(
        'CREATE INDEX message_links_channel_link_id ON message_links ("guildLinkId")'
    );
    await assert.rejects(
        channelIndex.up(params),
        /message_links_channel_link_id.*expected.*channelLinkId/
    );
    const rows = await db.query(
        "SELECT pg_get_indexdef('message_links_channel_link_id'::regclass,1,true) AS col",
        { type: QueryTypes.SELECT }
    );
    assert.deepEqual(rows, [{ col: '"guildLinkId"' }]);
});

it('refuses a hash index on the correct message link column', async (t) => {
    const params = indexParams();
    await channelIndex.down(params);
    t.after(async () => {
        await db.query('DROP INDEX IF EXISTS message_links_channel_link_id');
        await channelIndex.up(params);
    });
    await db.query(
        'CREATE INDEX message_links_channel_link_id ON message_links USING hash ("channelLinkId")'
    );
    const oid = await channelIndexOid();
    assert.ok(oid);
    await assert.rejects(channelIndex.up(params), /expected.*btree/i);
    assert.equal(await channelIndexOid(), oid);
});

it('upgrades populated links with a private nullable pending token and rolls back', async () => {
    const { default: runner } = await import('../../src/core/db/migrator');
    const { channel } = await bridge('upgrade5');
    const name = '00005-webhook-token-pending.js';
    assert.deepEqual(
        (await runner.up()).map((m) => m.name),
        [name]
    );
    const columns = () => db.getQueryInterface().describeTable('channel_links');
    assert.equal((await columns()).fluxerWebhookTokenPending.allowNull, true);
    assert.deepEqual(
        await db.query(
            'SELECT "fluxerWebhookTokenPending" FROM channel_links WHERE id=$1',
            { bind: [channel.id], type: QueryTypes.SELECT }
        ),
        [{ fluxerWebhookTokenPending: null }]
    );
    assert.ok(
        !(
            'fluxerWebhookTokenPending' in
            ((await channels.findById(channel.id)) ?? {})
        )
    );
    const pending = (value: string | null) =>
        db.query(
            'UPDATE channel_links SET "fluxerWebhookTokenPending"=$1 WHERE id=$2',
            { bind: [value, channel.id] }
        );
    await pending('T'.repeat(64));
    await assert.rejects(
        runner.down({ step: 1 }),
        /Recover pending webhook rotations/
    );
    await pending(null);
    await runner.down({ step: 1 });
    assert.ok(!('fluxerWebhookTokenPending' in (await columns())));
    await runner.up();
    assert.deepEqual(await runner.pending(), []);
});

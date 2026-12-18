import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { QueryTypes, type Sequelize } from 'sequelize';
import { up as baseline } from '../../src/core/db/migrations/00001-baseline';
import { up as indexes } from '../../src/core/db/migrations/00002-add-channel-link-indexes';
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
    const context = db.getQueryInterface();
    await baseline({ context, name: '00001-baseline' });
    await indexes({ context, name: '00002-add-channel-link-indexes' });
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

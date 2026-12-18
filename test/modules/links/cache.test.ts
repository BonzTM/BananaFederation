import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Transaction } from 'sequelize';
import { CachedGuildLinkRepository } from '../../../src/modules/links/db/cachedrepos/CachedGuildLinkRepository';
import { CachedChannelLinkRepository } from '../../../src/modules/links/db/cachedrepos/CachedChannelLinkRepository';
import { CachedMessageLinkRepository } from '../../../src/modules/links/db/cachedrepos/CachedMessageLinkRepository';

async function unused(): Promise<never> {
    throw new Error('Unexpected repository call');
}

const guild = {
    id: 'g',
    discordGuildId: 'd',
    fluxerGuildId: 'f',
    createdAt: new Date(0),
};
const channel = {
    id: 'c',
    guildLinkId: 'g',
    linkId: 'short',
    discordWebhookId: 'dh',
    discordWebhookToken: 'fixture',
    fluxerWebhookId: 'fh',
    fluxerWebhookToken: 'fixture',
    discordChannelId: 'dc',
    fluxerChannelId: 'fc',
    createdAt: new Date(0),
};
const message = {
    id: 'm',
    guildLinkId: 'g',
    channelLinkId: 'c',
    discordMessageId: 'dm',
    fluxerMessageId: 'fm',
    createdAt: new Date(0),
};

type ReadGate = { wait?: Promise<void> };

function store<T>(row: T, gate?: ReadGate) {
    let deleted = false;
    async function snapshot<V>(value: V) {
        await gate?.wait;
        return value;
    }
    const read = () => snapshot(deleted ? null : row);
    const count = () => snapshot(deleted ? 0 : 1);
    const remove = async () => {
        deleted = true;
    };
    return { read, count, remove };
}

function guildCache(gate?: ReadGate) {
    const { read, remove } = store(guild, gate);
    const cache = new CachedGuildLinkRepository(
        {
            create: unused,
            findAll: unused,
            findById: read,
            findByDiscordGuildId: read,
            findByFluxerGuildId: read,
            deleteById: remove,
        },
        0
    );
    return {
        remove: (tx?: Transaction) => cache.deleteById('g', tx),
        read: () =>
            Promise.all([
                cache.findById('g'),
                cache.findByDiscordGuildId('d'),
                cache.findByFluxerGuildId('f'),
            ]),
        full: [guild, guild, guild],
        empty: [null, null, null],
    };
}

function channelCache(gate?: ReadGate, messages = messageCache()) {
    const { read, count, remove } = store(channel, gate);
    const cache = new CachedChannelLinkRepository(
        {
            create: unused,
            deleteById: remove,
            findById: read,
            findByDiscordChannelId: read,
            findByFluxerChannelId: read,
            findByGuildAndLinkId: read,
            findAllByGuild: async () => ((await count()) ? [channel] : []),
            getChannelLinksCount: count,
            deleteByGuildLinkId: remove,
        },
        0,
        messages.cache
    );
    return {
        single: () => cache.deleteById(channel.id),
        remove: (tx?: Transaction) => cache.deleteByGuildLinkId('g', tx),
        read: () =>
            Promise.all([
                cache.findById('c'),
                cache.findByDiscordChannelId('dc'),
                cache.findByFluxerChannelId('fc'),
                cache.findByGuildAndLinkId('g', 'short'),
                cache.findAllByGuild('g'),
                cache.getChannelLinksCount(),
            ]),
        full: [channel, channel, channel, channel, [channel], 1],
        empty: [null, null, null, null, [], 0],
    };
}

function messageCache(gate?: ReadGate) {
    const { read, count, remove } = store(message, gate);
    const cache = new CachedMessageLinkRepository({
        createMessageLink: unused,
        deleteMessageLink: remove,
        deleteByChannelLinkId: remove,
        getMessageLinkById: read,
        getMessageLinkByDiscordMessageId: read,
        getMessageLinkByFluxerMessageId: read,
        getMessageLinksCount: count,
        deleteByGuildLinkId: remove,
    });
    return {
        cache,
        cascade: remove,
        remove: (tx?: Transaction) => cache.deleteByGuildLinkId('g', tx),
        read: () =>
            Promise.all([
                cache.getMessageLinkById('m'),
                cache.getMessageLinkByDiscordMessageId('dm'),
                cache.getMessageLinkByFluxerMessageId('fm'),
                cache.getMessageLinksCount(),
            ]),
        full: [message, message, message, 1],
        empty: [null, null, null, 0],
    };
}

for (const fixture of [guildCache, channelCache, messageCache]) {
    it(fixture.name + ' discards cache fills after commit', async () => {
        const { gate, release } = pendingRead();
        const { read, remove, full, empty } = fixture(gate);
        const callbacks: Array<() => void> = [];
        const inFlight = read();
        gate.wait = undefined;
        await remove({
            afterCommit(callback: () => void) {
                callbacks.push(callback);
            },
        } as Transaction);
        assert.equal(callbacks.length, 1);
        callbacks[0]();
        release();
        assert.deepEqual(await inFlight, full);
        assert.deepEqual(await read(), empty);
    });

    for (const outcome of ['commit', 'rollback', 'no transaction']) {
        it(fixture.name + ' invalidation on ' + outcome, async () => {
            const { read, remove, full, empty } = fixture();
            const callbacks: Array<() => void> = [];
            const tx = {
                afterCommit(callback: () => void) {
                    callbacks.push(callback);
                },
            } as Transaction;
            assert.deepEqual(await read(), full);
            if (outcome === 'no transaction') {
                await remove();
                assert.deepEqual(await read(), empty);
                return;
            }
            await remove(tx);
            assert.deepEqual(await read(), full);
            assert.equal(callbacks.length, 1);
            if (outcome === 'commit') callbacks[0]();
            else callbacks.length = 0;
            assert.deepEqual(await read(), outcome === 'commit' ? empty : full);
        });
    }
}

function pendingRead() {
    let release!: () => void;
    const gate: ReadGate = {
        wait: new Promise<void>((resolve) => {
            release = resolve;
        }),
    };
    return { gate, release };
}

it('channel deleteById blocks in-flight cache fills', async () => {
    const { gate, release } = pendingRead();
    const links = channelCache(gate);
    const pending = links.read();
    gate.wait = undefined;
    await links.single();
    release();
    assert.deepEqual(await pending, links.full);
    assert.deepEqual(await links.read(), links.empty);
});

for (const method of ['deleteMessageLink', 'deleteByChannelLinkId'] as const) {
    it(method + ' blocks in-flight message cache fills', async () => {
        const { gate, release } = pendingRead();
        const links = messageCache(gate);
        const pending = links.read();
        gate.wait = undefined;
        await links.cache[method](method === 'deleteMessageLink' ? 'm' : 'c');
        release();
        assert.deepEqual(await pending, links.full);
        assert.deepEqual(await links.read(), links.empty);
    });
}

it('message creation preserves an overlapping lookup but invalidates its count', async () => {
    const { gate, release } = pendingRead();
    let reads = 0;
    let count = 1;
    const cache = new CachedMessageLinkRepository({
        async createMessageLink() {
            count++;
        },
        async getMessageLinkById() {
            reads++;
            await gate.wait;
            return message;
        },
        async getMessageLinksCount() {
            const value = count;
            await gate.wait;
            return value;
        },
        getMessageLinkByDiscordMessageId: async () => ({
            ...message,
            id: 'new',
            discordMessageId: 'd2',
            fluxerMessageId: 'f2',
        }),
        getMessageLinkByFluxerMessageId: unused,
        deleteMessageLink: unused,
        deleteByGuildLinkId: unused,
        deleteByChannelLinkId: unused,
    });
    const lookup = cache.getMessageLinkById('m');
    const oldCount = cache.getMessageLinksCount();
    await cache.createMessageLink('g', 'c', 'd2', 'f2');
    release();
    assert.deepEqual(await lookup, message);
    assert.equal(await oldCount, 1);
    assert.equal(await cache.getMessageLinksCount(), 2);
    assert.deepEqual(await cache.getMessageLinkById('m'), message);
    assert.equal(reads, 1);
});

for (const path of ['single', 'guild', 'commit', 'rollback']) {
    it(
        'channel cascade invalidates message aliases and count on ' + path,
        async () => {
            const messages = messageCache();
            const channels = channelCache(undefined, messages);
            const callbacks: Array<() => void> = [];
            const tx = {
                afterCommit(fn: () => void) {
                    callbacks.push(fn);
                },
            } as Transaction;
            assert.deepEqual(await messages.read(), messages.full);
            if (path === 'single') await channels.single();
            else await channels.remove(path === 'guild' ? undefined : tx);
            await messages.cascade();
            if (path === 'commit' || path === 'rollback') {
                assert.deepEqual(await messages.read(), messages.full);
                if (path === 'rollback') return;
                callbacks.forEach((fn) => fn());
            }
            assert.deepEqual(await messages.read(), messages.empty);
        }
    );
}

it('channel creation prevents a stale count from being cached', async () => {
    const { gate, release } = pendingRead();
    let count = 0;
    const cache = new CachedChannelLinkRepository(
        {
            async create() {
                count++;
                return channel;
            },
            async getChannelLinksCount() {
                const snapshot = count;
                await gate.wait;
                return snapshot;
            },
            findById: unused,
            findByDiscordChannelId: unused,
            findByFluxerChannelId: unused,
            findByGuildAndLinkId: unused,
            findAllByGuild: unused,
            deleteById: unused,
            deleteByGuildLinkId: unused,
        },
        0,
        messageCache().cache
    );
    const pending = cache.getChannelLinksCount();
    await cache.create(channel);
    release();
    assert.equal(await pending, 0);
    assert.equal(await cache.getChannelLinksCount(), 1);
});

it('message creation cannot re-prime a link removed during read-back', async () => {
    const started = pendingRead();
    const { gate, release } = pendingRead();
    const { read, remove } = store(message);
    const cache = new CachedMessageLinkRepository({
        async createMessageLink() {},
        async getMessageLinkByDiscordMessageId() {
            const snapshot = await read();
            started.release();
            await gate.wait;
            return snapshot;
        },
        getMessageLinkById: read,
        getMessageLinkByFluxerMessageId: read,
        deleteMessageLink: remove,
        deleteByGuildLinkId: unused,
        deleteByChannelLinkId: unused,
        getMessageLinksCount: unused,
    });
    const creation = cache.createMessageLink('g', 'c', 'dm', 'fm');
    await started.gate.wait;
    await cache.deleteMessageLink('m');
    release();
    await creation;
    assert.equal(await cache.getMessageLinkById('m'), null);
    assert.equal(await cache.getMessageLinkByFluxerMessageId('fm'), null);
});

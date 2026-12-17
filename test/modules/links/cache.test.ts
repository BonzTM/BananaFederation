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

function store<T>(row: T) {
    let deleted = false;
    const read = async () => (deleted ? null : row);
    const count = async () => (deleted ? 0 : 1);
    const remove = async () => {
        deleted = true;
    };
    return { read, count, remove };
}

function guildCache() {
    const { read, remove } = store(guild);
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
        read: async () => [
            await cache.findById('g'),
            await cache.findByDiscordGuildId('d'),
            await cache.findByFluxerGuildId('f'),
        ],
        full: [guild, guild, guild],
        empty: [null, null, null],
    };
}

function channelCache() {
    const { read, count, remove } = store(channel);
    const cache = new CachedChannelLinkRepository(
        {
            create: unused,
            deleteById: unused,
            findById: read,
            findByDiscordChannelId: read,
            findByFluxerChannelId: read,
            findByGuildAndLinkId: read,
            findAllByGuild: async () => ((await count()) ? [channel] : []),
            getChannelLinksCount: count,
            deleteByGuildLinkId: remove,
        },
        0
    );
    return {
        remove: (tx?: Transaction) => cache.deleteByGuildLinkId('g', tx),
        read: async () => [
            await cache.findById('c'),
            await cache.findByDiscordChannelId('dc'),
            await cache.findByFluxerChannelId('fc'),
            await cache.findByGuildAndLinkId('g', 'short'),
            await cache.findAllByGuild('g'),
            await cache.getChannelLinksCount(),
        ],
        full: [channel, channel, channel, channel, [channel], 1],
        empty: [null, null, null, null, [], 0],
    };
}

function messageCache() {
    const { read, count, remove } = store(message);
    const cache = new CachedMessageLinkRepository({
        createMessageLink: unused,
        deleteMessageLink: unused,
        deleteByChannelLinkId: unused,
        getMessageLinkById: read,
        getMessageLinkByDiscordMessageId: read,
        getMessageLinkByFluxerMessageId: read,
        getMessageLinksCount: count,
        deleteByGuildLinkId: remove,
    });
    return {
        remove: (tx?: Transaction) => cache.deleteByGuildLinkId('g', tx),
        read: async () => [
            await cache.getMessageLinkById('m'),
            await cache.getMessageLinkByDiscordMessageId('dm'),
            await cache.getMessageLinkByFluxerMessageId('fm'),
            await cache.getMessageLinksCount(),
        ],
        full: [message, message, message, 1],
        empty: [null, null, null, 0],
    };
}

for (const fixture of [guildCache, channelCache, messageCache]) {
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

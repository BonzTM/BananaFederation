import type { FidelityRef } from '../../src/modules/relay';
import { FidelityService } from '../../src/modules/relay/fidelity/service';
import {
    discordMessage as discordSource,
    fluxerMessage,
    FakePorts,
} from '../modules/relay/fidelity-fakes';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { relayWebhookName } from '../../src/core/platforms/relayWebhookName';
import { describe, it } from 'node:test';
import {
    RelayPayloads,
    type RelayServices,
} from '../../src/wiring/relayPayloads';
import { RelayHistoryPorts } from '../../src/wiring/historyPorts';
import { RelayLookups } from '../../src/wiring/relayLookups';
import type { RelayLookupPorts } from '../../src/modules/relay/types';

const MESSAGE_LINK = {
    id: 'ml',
    guildLinkId: 'gl',
    channelLinkId: 'cl',
    discordMessageId: 'd-msg',
    fluxerMessageId: 'f-msg',
};

function bridge(
    channelLink: object | null = {
        discordChannelId: 'dc',
        fluxerChannelId: 'fc',
    }
) {
    const linkService = {
        getMessageLinkByDiscordMessageId: async (id: string) =>
            id === 'd-msg' ? MESSAGE_LINK : null,
        getMessageLinkByFluxerMessageId: async (id: string) =>
            id === 'f-msg' ? MESSAGE_LINK : null,
        getChannelLinkById: async () => channelLink,
        getGuildLinkById: async (id: string) =>
            id === 'gl' ? { discordGuildId: 'dg', fluxerGuildId: 'fg' } : null,
    };
    const emojis = (guild: string) => [
        { id: `${guild}-1`, name: 'party', animated: null },
        { id: `${guild}-2`, name: null, animated: false },
    ];
    const services = {
        fidelityRef: { current: null },
        linkService,
        discordEntityResolver: { fetchEmojis: async (g: string) => emojis(g) },
        fluxerEntityResolver: { fetchEmojis: async (g: string) => emojis(g) },
    } as unknown as RelayServices;
    // Typed as the port, so the bridge is checked to fit it.
    const ports: RelayLookupPorts = new RelayLookups(services);
    return ports;
}

describe('Relay lookups', () => {
    it('finds a bridged message pair by either message ID', async () => {
        const expected = {
            guildLinkId: 'gl',
            discord: { channelId: 'dc', messageId: 'd-msg' },
            fluxer: { channelId: 'fc', messageId: 'f-msg' },
        };
        assert.deepEqual(
            await bridge().bridgedMessage('discord', 'd-msg'),
            expected
        );
        assert.deepEqual(
            await bridge().bridgedMessage('fluxer', 'f-msg'),
            expected
        );
    });

    it('returns null without a message or channel link', async () => {
        assert.equal(await bridge().bridgedMessage('discord', 'nope'), null);
        assert.equal(
            await bridge(null).bridgedMessage('discord', 'd-msg'),
            null
        );
    });

    it("finds a custom emoji on the side's server", async () => {
        assert.deepEqual(await bridge().guildEmoji('fluxer', 'gl', 'fg-1'), {
            id: 'fg-1',
            name: 'party',
            animated: false,
        });
        assert.equal(await bridge().guildEmoji('discord', 'gl', 'fg-1'), null);
        assert.equal(await bridge().guildEmoji('discord', 'gl', 'dg-2'), null);
        assert.equal(
            await bridge().guildEmoji('discord', 'nope', 'dg-1'),
            null
        );
    });
});

/** A Discord message with just what the relay's transformer reads. */
function discordMessage(content: string) {
    return {
        content,
        client: {
            users: { cache: new Map() },
            channels: { cache: new Map() },
        },
        guild: null,
        attachments: [],
        stickers: [],
        poll: null,
        embeds: [],
        reference: null,
        author: { username: 'alice', avatarURL: () => null },
    };
}

describe('History Fluxer copies', () => {
    function withPrefix(commandPrefix: string) {
        const services = {
            fidelityRef: { current: null },
            linkService: { getGuildLinkById: async () => null },
            commandPrefix,
        } as unknown as RelayServices;
        return new RelayHistoryPorts(new RelayPayloads(services));
    }

    it('defuses a leading command prefix so Fluxer never runs it', async () => {
        const payload = await withPrefix('!b ').payload(
            discordMessage('!b unlink'),
            'gl'
        );
        assert.equal(payload.content, '​!b unlink');
    });

    it('leaves other content alone', async () => {
        const payload = await withPrefix('!b ').payload(
            discordMessage('hello !b unlink'),
            'gl'
        );
        assert.equal(payload.content, 'hello !b unlink');
    });
});

it('keeps unrelated webhook posts in history when display names match the bridge', async () => {
    const name = relayWebhookName('discord', '123');
    const hooks = new Collection([
        ['unrelated', { name, owner: { id: 'other' }, applicationId: null }],
        ['unverified', { name, owner: null, applicationId: null }],
        ['renamed', { name: 'old', owner: { id: 'bot' }, applicationId: null }],
        ['prior', { name: 'old', owner: null, applicationId: 'app' }],
    ]);
    const channel = { fetchWebhooks: async () => hooks };
    const discordClient = {
        user: { id: 'bot' },
        application: { id: 'app' },
        channels: { fetch: async () => channel },
    };
    const instance = new RelayHistoryPorts(
        new RelayPayloads({
            fidelityRef: { current: null },
            discordClient,
        } as unknown as RelayServices)
    );
    assert.deepEqual(
        await instance.bridgeWebhookIds('123'),
        new Set(['renamed', 'prior'])
    );
});

it('uses the services rendering reference for payloads in both directions', async () => {
    const fidelityRef: FidelityRef = { current: null };
    const payloads = new RelayPayloads({
        fidelityRef,
        linkService: { getGuildLinkById: async () => null },
    } as unknown as RelayServices);
    fidelityRef.current = new FidelityService(new FakePorts());
    const fluxer = await payloads.toFluxerPayload(
        discordSource({ content: '<@101>' }),
        'gl'
    );
    const discord = await payloads.toDiscordPayload(
        fluxerMessage({ content: '<@201>' }),
        'gl'
    );
    assert.equal(fluxer.content, '<@201>');
    assert.equal(discord.content, '<@101>');
});

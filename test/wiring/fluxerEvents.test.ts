import { EventEmitter } from 'node:events';
import { createIdentityModule } from '../../src/modules/identity/module';
import { PostgresIdentityStore } from '../../src/modules/identity/store';
import * as sdk from '@fluxerjs/core';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { VoiceChannel } from '@fluxerjs/core';
import {
    eventCases,
    message,
    start,
    type Platform,
} from '../support/platformEvents';
import { recorder } from '../support/platformFakes';

const msg = (content?: string) =>
    message(Object.create(sdk.TextChannel.prototype), content);
const platform: Platform = {
    side: 'fluxer',
    name: 'Fluxer',
    target: 'Discord',
    sdkName: '@fluxerjs/core',
    sdk,
    ready: 'ready',
    message: msg,
    edited: { editedAt: new Date(42) },
    hook: 'fh',
    setter: 'setFluxerClient',
    sourceResolver: 'fluxerEntityResolver',
    stats: 'fluxerStatsService',
    channelLookup: 'getChannelLinkByFluxerChannelId',
    messageLookup: 'getMessageLinkByFluxerMessageId',
    direction: 'fluxer_to_discord',
    destinationResolver: 'discordEntityResolver',
    update: 'editMessageViaDiscordWebhook',
    destination: ['dg', 'dc', 'dm'],
    destinationHook: 'discord-hook',
};
const options = {
    intents: 0,
    rest: { timeout: 120000 },
    waitForGuilds: true,
    cache: { guilds: 16, channels: 32 },
    presence: {
        status: 'online',
        customStatus: { text: 'Bridging to Discord' },
    },
    instance: {
        api: 'https://api.invalid',
        media: undefined,
        static_cdn: undefined,
        invite: undefined,
    },
};

describe('Fluxer gateway', () => {
    eventCases(platform);

    it('constructs directly and pushes health once on ready', async (t) => {
        const f = await start(t, platform);
        assert.deepEqual(f.discovery.calls, []);
        assert.deepEqual(f.client.options, options);
        await f.client.send('ready');
        t.mock.timers.tick(60000);
        assert.deepEqual(f.logs(), ['Fluxer bot is ready!']);
        assert.deepEqual(f.healthCheckService.pushFluxerHealthStatus.calls, [
            [],
        ]);
        assert.deepEqual(f.queueService.drain.calls, []);
    });

    it('uses discovery with the same options when configured', async (t) => {
        const f = await start(t, platform, { domain: 'example.invalid' });
        assert.deepEqual(f.discovery.calls, [['example.invalid', options]]);
    });

    it('hands each client to the voice listener before login', async (t) => {
        const tokens: unknown[] = [];
        await start(t, platform, {
            followVoice: (client) => tokens.push(client.token),
        });
        assert.deepEqual(tokens, [undefined]);
    });

    it('ignores bridge commands from bots and DMs', async (t) => {
        const f = await start(t, platform);
        const bot = {
            ...msg('!b help'),
            author: { id: 'bot', bot: true },
            webhookId: 'unrelated',
        };
        const dm = { ...msg('!b help'), guildId: null };
        await f.client.send('messageCreate', bot);
        await f.client.send('messageCreate', dm);
        assert.deepEqual(f.help.calls, []);
        assert.deepEqual(bot.delete.calls, []);
        assert.deepEqual(dm.delete.calls, []);
        assert.deepEqual(f.relay.calls, []);
    });

    it('relays voice chat but skips DMs and unsupported channels', async (t) => {
        const f = await start(t, platform);
        const voice = {
            ...msg(),
            channel: Object.create(VoiceChannel.prototype),
        };
        await f.client.send('messageCreate', { ...msg(), guildId: null });
        await f.client.send('messageCreate', { ...msg(), channel: {} });
        await f.client.send('messageCreate', voice);
        assert.deepEqual(f.relay.calls, [[voice]]);
    });

    it('fetches linked partial edits and checks the fetched webhook before applying', async (t) => {
        const f = await start(t, platform);
        const edit = { ...msg('changed'), editedAt: new Date() };
        const fetch = recorder(edit);
        const partial = { partial: true, channelId: 'room', fetch };
        await f.client.send('messageUpdate', null, {
            ...partial,
            fetch: recorder({ ...edit, webhookId: 'foreign' }),
        });
        assert.deepEqual(f.transform.calls, []);
        await f.client.send('messageUpdate', null, partial);
        assert.deepEqual(fetch.calls, [[]]);
        assert.deepEqual(f.linkService.getChannelLinkByFluxerChannelId.calls, [
            ['room'],
            ['room'],
        ]);
        assert.deepEqual(f.transform.calls, [[edit, ['emoji']]]);
        fetch.fail();
        await f.client.send('messageUpdate', null, partial);
        assert.deepEqual(f.logs(), [
            '[relay] Could not apply a fluxer edit in channel room (Error)',
        ]);
    });
});

it('delivers a Fluxer link DM to identity while ignoring prefixed DM commands', async (t) => {
    const f = await start(t, platform);
    const sendDm = recorder(undefined);
    const store = PostgresIdentityStore.prototype;
    t.mock.method(store, 'pairFor', async () => null);
    t.mock.method(store, 'failuresSince', async () => 0);
    const save = t.mock.method(store, 'saveCode', async () => {});
    const identity = createIdentityModule({
        discordClient: new EventEmitter(),
        fluxerClientRef: { current: f.client },
        ports: { sendDm },
        commandPrefix: '!b ',
    } as never);
    await identity.start({
        logger: f.logger,
        boundary: { handler: (_: string, task: string, fn: unknown) => fn },
    } as never);
    t.after(() => identity.stop());
    await f.client.send('messageCreate', { ...msg('link'), guildId: null });
    assert.equal(save.mock.callCount(), 1);
    assert.deepEqual(sendDm.calls[0].slice(0, 2), ['fluxer', 'user']);
    assert.match(String(sendDm.calls[0][2]), /Your code is/);
    await f.client.send('messageCreate', { ...msg('!b help'), guildId: null });
    assert.deepEqual(f.help.calls, []);
    assert.equal(sendDm.calls.length, 1);
});

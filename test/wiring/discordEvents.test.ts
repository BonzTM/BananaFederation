import * as sdk from 'discord.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GatewayIntentBits as Intent, Partials } from 'discord.js';
import {
    eventCases,
    message,
    start,
    type Platform,
} from '../support/platformEvents';
import { recorder } from '../support/platformFakes';
import {
    markFluxerApiBlocked,
    markFluxerApiOk,
} from '../../src/core/platforms/fluxerApiGuard';

const base = {
    intents: [Intent.Guilds, Intent.GuildMessages, Intent.MessageContent],
    partials: [Partials.Message, Partials.Channel],
    presence: {
        status: 'online',
        activities: [{ name: 'Bridging to Fluxer', type: 0 }],
    },
};
const msg = (content?: string) =>
    message(
        {
            isTextBased: () => true,
            isDMBased: () => false,
            isThread: () => false,
        },
        content
    );
const platform: Platform = {
    side: 'discord',
    name: 'Discord',
    target: 'Fluxer',
    sdkName: 'discord.js',
    sdk,
    ready: 'clientReady',
    message: msg,
    edited: { editedTimestamp: 42 },
    hook: 'dh',
    setter: 'setDiscordClient',
    sourceResolver: 'discordEntityResolver',
    stats: 'discordStatsService',
    channelLookup: 'getChannelLinkByDiscordChannelId',
    messageLookup: 'getMessageLinkByDiscordMessageId',
    direction: 'discord_to_fluxer',
    destinationResolver: 'fluxerEntityResolver',
    update: 'editMessageViaFluxerWebhook',
    destination: ['fg', 'fc', 'fm'],
    destinationHook: 'flux-hook',
};

describe('Discord gateway', () => {
    eventCases(platform);

    it('uses base intents and partials without extensions', async (t) => {
        const { client } = await start(t, platform);
        assert.deepEqual(client.options, base);
    });

    it('appends module options and routes guild commands without adding listeners', async (t) => {
        const command = recorder(undefined);
        const factory = t.mock.fn(() => ({ handleCommand: command }));
        const extend = {
            intents: [Intent.DirectMessages],
            partials: [Partials.User],
            commands: { verify: factory },
        };
        const { client, relay } = await start(t, platform, { extend });
        assert.deepEqual(client.options, {
            ...base,
            intents: [...base.intents, Intent.DirectMessages],
            partials: [...base.partials, Partials.User],
        });
        assert.deepEqual(client.registrations, [
            'once clientReady',
            'on error',
            'on messageDelete',
            'on messageDeleteBulk',
            'on messageUpdate',
            'on messageCreate',
        ]);
        assert.deepEqual(factory.mock.calls[0].arguments, [client]);
        const m = msg('!b verify code');
        await client.send('messageCreate', { ...m, inGuild: () => false });
        await client.send('messageCreate', {
            ...m,
            author: { id: 'other', bot: true },
        });
        await client.send('messageCreate', m);
        assert.deepEqual(command.calls, [[m, 'verify', 'code']]);
        assert.deepEqual(relay.calls, []);
    });

    it('starts queue draining and pushes health immediately and every 30 seconds', async (t) => {
        const f = await start(t, platform);
        f.queueService.drain.fail();
        await f.client.send('clientReady');
        const args = [f.webhookService, f.linkService];
        assert.deepEqual(f.queueService.drain.calls, [args]);
        assert.deepEqual(f.queueService.startDrainInterval.calls, [args]);
        assert.deepEqual(f.logs(), [
            'Discord bot logged in as bridge',
            'Startup queue drain failed',
        ]);
        const health = f.healthCheckService.pushDiscordHealthStatus;
        t.mock.timers.tick(29999);
        assert.equal(health.calls.length, 1);
        t.mock.timers.tick(30001);
        assert.equal(health.calls.length, 3);
    });

    it('skips threads, direct messages, and deletes while Fluxer is blocked', async (t) => {
        const f = await start(t, platform);
        const m = msg();
        await f.client.send('messageCreate', {
            ...m,
            channel: { ...m.channel, isThread: () => true },
        });
        await f.client.send('messageCreate', { ...m, inGuild: () => false });
        await f.client.send('messageDelete', { ...m, inGuild: () => false });
        assert.deepEqual(f.relay.calls, []);
        assert.deepEqual(f.queueService.beforeChange.calls, []);
        t.after(markFluxerApiOk);
        markFluxerApiBlocked();
        await f.client.send('messageDelete', m);
        assert.deepEqual(f.fluxerEntityResolver.fetchMessage.calls, []);
        assert.deepEqual(f.linkService.deleteMessageLink.calls, []);
    });
});

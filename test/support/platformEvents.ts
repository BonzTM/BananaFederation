import * as guard from '../../src/core/platforms/fluxerApiGuard';
import { TextChannel, ThreadChannel } from '@fluxerjs/core';
import { GatewayIntentBits } from 'discord.js';
import type { FidelityRef } from '../../src/modules/relay';
import { FidelityService } from '../../src/modules/relay/fidelity/service';
import {
    discordMessage,
    fluxerMessage,
    FakePorts,
} from '../modules/relay/fidelity-fakes';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import {
    createCatchUpHooks,
    RelayGate,
} from '../../src/modules/relay/catchUp/gate';
import { Gateway, modules, recorder } from './platformFakes';

type Side = 'discord' | 'fluxer';
export interface Platform {
    side: Side;
    name: 'Discord' | 'Fluxer';
    target: 'Discord' | 'Fluxer';
    sdkName: string;
    sdk: object;
    ready: string;
    hook: string;
    message: (content?: string) => ReturnType<typeof message>;
    edited: { editedAt: Date } | { editedTimestamp: number };
    setter: 'setDiscordClient' | 'setFluxerClient';
    sourceResolver: 'discordEntityResolver' | 'fluxerEntityResolver';
    stats: 'discordStatsService' | 'fluxerStatsService';
    channelLookup:
        | 'getChannelLinkByDiscordChannelId'
        | 'getChannelLinkByFluxerChannelId';
    messageLookup:
        | 'getMessageLinkByDiscordMessageId'
        | 'getMessageLinkByFluxerMessageId';
    direction: string;
    destinationResolver: 'discordEntityResolver' | 'fluxerEntityResolver';
    update: 'editMessageViaFluxerWebhook' | 'editMessageViaDiscordWebhook';
    destination: readonly [string, string, string];
    destinationHook: string;
}

export function message(channel: object, content = 'hello') {
    return {
        id: 'source',
        channelId: 'room',
        guildId: 'guild',
        inGuild: () => true,
        channel,
        content,
        author: {
            id: 'user',
            username: 'Alice',
            bot: false,
            displayAvatarURL: () => 'https://example.org/avatar.png',
        },
        reply: recorder(undefined),
        delete: recorder(undefined),
    };
}

function links() {
    const channel = {
        discordWebhookId: 'dh',
        fluxerWebhookId: 'fh',
        discordChannelId: 'dc',
        fluxerChannelId: 'fc',
        guildLinkId: 'guild-link',
    };
    const link = {
        id: 'pair',
        channelLinkId: 'channel-link',
        discordMessageId: 'dm',
        fluxerMessageId: 'fm',
    };
    return {
        getChannelLinkByDiscordChannelId: recorder(channel),
        getChannelLinkByFluxerChannelId: recorder(channel),
        getMessageLinkByDiscordMessageId: recorder(link),
        getMessageLinkByFluxerMessageId: recorder(link),
        getChannelLinkById: recorder(channel),
        getGuildLinkById: recorder({
            discordGuildId: 'dg',
            fluxerGuildId: 'fg',
        }),
        deleteMessageLink: recorder(undefined),
    };
}
function clients() {
    return {
        setDiscordClient: recorder(undefined),
        setFluxerClient: recorder(undefined),
    };
}
function resolver(fluxer = false) {
    const sendTyping = recorder(undefined);
    const channel = fluxer
        ? Object.create(TextChannel.prototype)
        : {
              isTextBased: () => true,
              isDMBased: () => false,
              isThread: () => false,
          };
    Object.assign(channel, { sendTyping });
    const remove = recorder(undefined);
    return {
        ...clients(),
        remove,
        sendTyping,
        resolveChannel: recorder(channel),
        fetchMessage: recorder({ delete: remove }),
        fetchEmojis: recorder(['emoji']),
    };
}
function services() {
    return {
        linkService: links(),
        deleteCandidates: recorder(new Set(['1', '3', '4'])),
        webhookService: {
            ...clients(),
            getFluxerWebhook: recorder('flux-hook'),
            getDiscordWebhook: recorder('discord-hook'),
            editMessageViaDiscordWebhook: recorder(undefined),
            editMessageViaFluxerWebhook: recorder(undefined),
        },
        healthCheckService: {
            ...clients(),
            pushDiscordHealthStatus: recorder(undefined),
            pushFluxerHealthStatus: recorder(undefined),
        },
        discordStatsService: { setClient: recorder(undefined) },
        fluxerStatsService: { setClient: recorder(undefined) },
        dbStatsService: {},
        discordEntityResolver: resolver(),
        fluxerEntityResolver: resolver(true),
        queueService: {
            submit: recorder(undefined),
            drain: recorder(undefined),
            startDrainInterval: recorder(undefined),
            beforeChange: recorder(false),
        },
    };
}

function fixtures(
    t: TestContext,
    platform: Platform,
    domain?: string,
    typing = false
) {
    const mocks = modules(t);
    const discovery = recorder(undefined);
    const user = t.mock.fn(async (id: string) => ({ id, bot: id === 'bot' }));
    const channel = t.mock.fn(async (id: string) =>
        id === 'thread'
            ? Object.create(ThreadChannel.prototype)
            : platform.message().channel
    );
    class Client extends Gateway {
        readonly users = { resolve: user };
        readonly channels = { resolve: channel };
        static async fromDiscovery(host: string, options: unknown) {
            await discovery(host, options);
            return new Client(options);
        }
    }
    mocks.replace(platform.sdkName, {
        ...platform.sdk,
        Client,
    });
    // Loading the real queue imports a model that initializes Sequelize.
    mocks.replace('../../src/core/db/models/QueuedMessageModel', {});
    t.mock.method(console, 'log', () => {});
    mocks.replace('../../src/core/config/env', {
        DISCORD_TOKEN: 'fake-discord',
        FLUXER_TOKEN: 'fake-fluxer',
        COMMAND_PREFIX: '!b ',
        DELETE_INVOCATION: true,
        RELAY_TYPING: typing,
        FLUXER_CHANNEL_CACHE_LIMIT: 32,
        FLUXER_GUILD_CACHE_LIMIT: 16,
        AUTODISCOVERY_FLUXER_DOMAIN: domain,
        FLUXER_API_URL: 'https://api.invalid',
    });
    return { ...mocks, discovery, user, channel };
}

function collaborators(
    t: TestContext,
    load: ReturnType<typeof modules>['load'],
    { name, target, side }: Platform
) {
    const relay = recorder(undefined);
    const transform = recorder({ content: 'rendered' });
    const help = recorder(undefined);
    const root = '../../src/modules';
    // Spy at the public collaborator methods, leaving command dispatch,
    // channel checks, edit application and catch-up ordering intact.
    const spy = (
        path: string,
        method: string,
        fn: (...args: unknown[]) => unknown
    ) => {
        const prototype = load(path).default.prototype;
        return t.mock.method(prototype, method, fn);
    };
    const relaySpy = spy(
        root + '/relay/messageRelay/' + name + 'To' + target + 'MessageRelay',
        'relayMessage',
        relay
    );
    const transformSpy = spy(
        root + '/relay/messageTransformer/' + name + 'MessageTransformer',
        'transformMessage',
        transform
    );
    spy(
        root + '/links/commands/' + side + '/Help' + name + 'CommandHandler',
        'handleCommand',
        help
    );
    return {
        relay,
        transform,
        help,
        useRealTransformer: () => transformSpy.mock.restore(),
        useRealRelay: () => relaySpy.mock.restore(),
    };
}

export async function start(
    t: TestContext,
    platform: Platform,
    options: {
        extend?: object;
        gated?: boolean;
        typing?: boolean;
        domain?: string;
        fidelityRef?: FidelityRef;
        followVoice?: (client: Gateway) => void;
    } = {}
) {
    const { side } = platform;
    t.mock.timers.enable({
        apis: ['Date', 'setInterval', 'setTimeout'],
        now: 1700000000000,
    });
    const { load, logger, discovery, user, channel } = fixtures(
        t,
        platform,
        options.domain,
        options.typing
    );
    const calls = collaborators(t, load, platform);
    const copied = recorder(false);
    const gate = new RelayGate(copied, logger, true);
    const deps = services();
    const entry = load('../../src/wiring/' + side + 'Events').default;
    const client = await entry({
        ...deps,
        fidelityRef: options.fidelityRef ?? { current: null },
        extend: options.extend,
        followVoice: options.followVoice,
        catchUp: options.gated ? createCatchUpHooks(gate) : undefined,
    });
    assert.ok(client instanceof Gateway);
    assert.equal(client.token, 'fake-' + side);
    const logs = () => logger.entries.map((e) => e.message);
    return {
        client,
        ...deps,
        ...calls,
        logs,
        logger,
        gate,
        copied,
        discovery,
        user,
        channel,
    };
}

function liveRenderingCase(platform: Platform) {
    const { side, message } = platform;
    it('uses the supplied rendering reference for live copies', async (t) => {
        const fidelityRef: FidelityRef = { current: null };
        const f = await start(t, platform, { fidelityRef });
        f.useRealRelay();
        f.useRealTransformer();
        const source =
            side === 'discord'
                ? discordMessage({ content: '<@101>' })
                : fluxerMessage({ content: '<@201>' });
        fidelityRef.current = new FidelityService(new FakePorts());
        await f.client.send('messageCreate', { ...message(), ...source });
        assert.equal(f.queueService.submit.calls.length, 1);
        const [copy] = f.queueService.submit.calls[0];
        assert.partialDeepStrictEqual(copy, {
            payload: { content: side === 'discord' ? '<@201>' : '<@101>' },
        });
    });
}

export function eventCases(platform: Platform) {
    const { name, side, hook, message, setter } = platform;
    typingCases(platform);
    liveRenderingCase(platform);
    commandCases(platform);
    changeCases(platform);
    it('registers only the six gateway handlers and shares the logged-in client', async (t) => {
        const f = await start(t, platform);
        assert.deepEqual(f.client.registrations, [
            'once ' + platform.ready,
            'on error',
            'on messageDelete',
            'on messageDeleteBulk',
            'on messageUpdate',
            'on messageCreate',
        ]);
        const resolver = f[platform.sourceResolver];
        const stats = f[platform.stats];
        for (const call of [
            f.webhookService[setter],
            resolver[setter],
            f.healthCheckService[setter],
            stats.setClient,
        ]) {
            assert.equal(call.calls.length, 1);
            assert.equal(call.calls[0][0], f.client);
        }
    });

    it('logs client errors and rejected relays, then accepts another message', async (t) => {
        const f = await start(t, platform);
        const error = new Error('gateway');
        await f.client.send('error', error);
        f.relay.fail();
        const first = message();
        const second = { ...message(), id: 'second' };
        await f.client.send('messageCreate', first);
        await f.client.send('messageCreate', second);
        assert.deepEqual(f.relay.calls, [[first], [second]]);
        assert.deepEqual(f.logger.entries, [
            { level: 'error', message: name + ' client error:', meta: [error] },
            {
                level: 'error',
                message: 'Live ' + side + ' relay failed for source source',
                meta: [],
            },
        ]);
    });

    it('skips itself and linked webhook commands but passes ordinary bots and webhook posts to the relay', async (t) => {
        const f = await start(t, platform);
        const bot = { ...message(), author: { id: 'other', bot: true } };
        const post = { ...message(), webhookId: hook };
        await f.client.send('messageCreate', {
            ...bot,
            author: { id: 'self' },
        });
        await f.client.send('messageCreate', { ...post, content: '!b help' });
        await f.client.send('messageCreate', bot);
        await f.client.send('messageCreate', post);
        const lookup = f.linkService[platform.channelLookup];
        assert.deepEqual(lookup.calls, [['room']]);
        assert.deepEqual(f.help.calls, []);
        assert.deepEqual(f.relay.calls, [[bot], [post]]);
    });

    it('drops a matching webhook post inside the relay before guild lookup', async (t) => {
        const f = await start(t, platform);
        f.useRealRelay();
        await f.client.send('messageCreate', {
            ...message(),
            webhookId: hook,
        });
        const lookup = f.linkService[platform.channelLookup];
        assert.deepEqual(lookup.calls, [['room']]);
        assert.deepEqual(f.linkService.getGuildLinkById.calls, []);
        assert.deepEqual(f.logs(), []);
    });
}
function commandCases(platform: Platform) {
    const { side, hook, message } = platform;
    it('dispatches help with arguments and deletes even a failed guild invocation', async (t) => {
        const f = await start(t, platform);
        const m = message('!b help  one two');
        f.help.fail();
        m.delete.fail();
        await f.client.send('messageCreate', m);
        assert.deepEqual(f.help.calls, [[m, 'help', 'one', 'two']]);
        assert.deepEqual(m.delete.calls, [[]]);
        assert.deepEqual(f.logs(), [
            'Error executing ' + side + ' command "help"',
            'Failed to delete invocation message',
        ]);
        assert.deepEqual(f.relay.calls, []);
    });

    it('replies to unknown commands without deleting or relaying them', async (t) => {
        const f = await start(t, platform);
        const m = message('!b missing');
        await f.client.send('messageCreate', m);
        assert.equal(m.reply.calls.length, 1);
        assert.match(
            JSON.stringify(m.reply.calls[0]),
            /Unknown command: .*missing.*!b help/
        );
        assert.deepEqual(m.delete.calls, []);
        assert.deepEqual(f.relay.calls, []);
        m.reply.fail();
        await assert.rejects(
            f.client.send('messageCreate', m),
            /fixture failure/
        );
    });

    it('propagates a failed webhook command lookup', async (t) => {
        const f = await start(t, platform);
        const lookup = f.linkService[platform.channelLookup];
        lookup.fail();
        await assert.rejects(
            f.client.send('messageCreate', {
                ...message('!b help'),
                webhookId: hook,
            }),
            /fixture failure/
        );
        assert.deepEqual(f.help.calls, []);
    });
}
function changeCases(platform: Platform) {
    const { side, direction, message, destination } = platform;
    it('filters invalid bulk IDs and warns once with the number over the limit', async (t) => {
        const f = await start(t, platform);
        const ids = [
            '0',
            'bad',
            '18446744073709551616',
            ...Array.from({ length: 100 }, (_, i) => String(i + 1)),
        ];
        const bulk =
            side === 'discord'
                ? new Map(ids.map((id) => [id, { ...message(), id }]))
                : { channelId: 'room', ids };
        await f.client.send('messageDeleteBulk', bulk, { id: 'room' });
        assert.deepEqual(f.deleteCandidates.calls, [[side, ids.slice(3, 100)]]);
        const warnings = f.logger.entries.filter((e) => e.level === 'warn');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0].message, /\b3\b/);
    });

    it('falls back to serial single deletes if the bulk lookup fails', async (t) => {
        const f = await start(t, platform);
        f.deleteCandidates.fail();
        const ids = ['1', '2', '3'];
        const bulk =
            side === 'discord'
                ? new Map(ids.map((id) => [id, { ...message(), id }]))
                : { channelId: 'room', ids };
        const order: string[] = [];
        t.mock.method(
            f.queueService,
            'beforeChange',
            async (_: string, id: string) => {
                order.push(id);
                return id === '2';
            }
        );
        t.mock.method(f.linkService, 'deleteMessageLink', async () => {
            order.push('unlink');
        });
        await f.client.send('messageDeleteBulk', bulk, { id: 'room' });
        assert.deepEqual(order, ['1', 'unlink', '2', '3', 'unlink']);
        assert.equal(f[platform.destinationResolver].remove.calls.length, 2);
        assert.match(f.logs()[0], /bulk delete/i);
    });

    it('routes bulk deletes through gated single deletes and isolates failures', async (t) => {
        const f = await start(t, platform, { gated: true });
        const ids = Array.from({ length: 101 }, (_, i) => String(i + 1));
        const resolver = f[platform.destinationResolver];
        resolver.remove.fail();
        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
            release = resolve;
        });
        const scan = f.gate.exclusive(side, 'room', () => hold);
        const bulk =
            side === 'discord'
                ? new Map(ids.map((id) => [id, { ...message(), id }]))
                : { channelId: 'room', ids };
        const deletion = f.client.send('messageDeleteBulk', bulk, {
            id: 'room',
        });
        await Promise.resolve();
        assert.equal(f.deleteCandidates.calls.length, 0);
        release();
        await Promise.all([scan, deletion]);
        assert.deepEqual(f.deleteCandidates.calls, [[side, ids.slice(0, 100)]]);
        assert.deepEqual(
            f.queueService.beforeChange.calls,
            ['1', '3', '4'].map((id) => [direction, id, f.linkService])
        );
        assert.deepEqual(f.linkService[platform.messageLookup].calls, [
            ['1'],
            ['3'],
            ['4'],
        ]);
        assert.equal(resolver.remove.calls.length, 3);
        assert.deepEqual(f.linkService.deleteMessageLink.calls, [
            ['pair'],
            ['pair'],
        ]);
    });

    it('holds live copies and deletes behind catch-up only in the affected channel', async (t) => {
        const f = await start(t, platform, { gated: true });
        const m = message();
        const other = { ...m, channelId: 'elsewhere', id: 'next' };
        let release!: () => void;
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });
        const scan = f.gate.exclusive(side, 'room', () => wait);
        const live = f.client.send('messageCreate', m);
        const edit = { ...m, content: 'changed', ...platform.edited };
        const update = f.client.send('messageUpdate', m, edit);
        const deletion = f.client.send('messageDelete', m);
        await f.client.send('messageCreate', other);
        assert.deepEqual(f.relay.calls, [[other]]);
        assert.equal(f.queueService.beforeChange.calls.length, 0);
        assert.equal(f.transform.calls.length, 0);
        release();
        await Promise.all([scan, live, update, deletion]);
        const changes = f.queueService.beforeChange.calls;
        assert.equal(changes.length, 2);
        assert.deepEqual(changes[0].slice(0, 3), [
            direction,
            m.id,
            f.linkService,
        ]);
        assert.equal(typeof changes[0][3], 'function');
        assert.deepEqual(changes[1], [direction, m.id, f.linkService]);
        assert.deepEqual(f.transform.calls, [[edit, ['emoji']]]);
        assert.deepEqual(f.copied.calls, [
            [side, 'next'],
            [side, 'source'],
        ]);
        assert.deepEqual(f.relay.calls, [[other], [m]]);
        assert.deepEqual(f.linkService.deleteMessageLink.calls, [['pair']]);
    });

    it('ignores webhook and preview updates', async (t) => {
        const f = await start(t, platform);
        const m = message();
        const edit = {
            ...m,
            content: 'new',
            ...platform.edited,
        };
        await f.client.send('messageUpdate', m, {
            ...edit,
            webhookId: 'foreign',
        });
        await f.client.send('messageUpdate', edit, edit);
        assert.equal(f.queueService.beforeChange.calls.length, 0);
    });
    it('renders a content edit with destination emojis', async (t) => {
        const f = await start(t, platform);
        const m = message();
        const edit = {
            ...m,
            content: 'new',
            ...platform.edited,
        };
        await f.client.send('messageUpdate', m, edit);
        const check = f.queueService.beforeChange.calls[0];
        assert.deepEqual(check.slice(0, 3), [
            direction,
            'source',
            f.linkService,
        ]);
        assert.equal(typeof check[3], 'function');
        const resolver = f[platform.destinationResolver];
        assert.deepEqual(resolver.fetchEmojis.calls, [[destination[0]]]);
        assert.deepEqual(f.transform.calls, [[edit, ['emoji']]]);
        const hooks = f.webhookService;
        const update = hooks[platform.update];
        assert.deepEqual(update.calls, [
            [platform.destinationHook, destination[2], { content: 'rendered' }],
        ]);
    });

    it('checks queued work, resolves the destination and unlinks only after deletion succeeds', async (t) => {
        const f = await start(t, platform);
        const resolver = f[platform.destinationResolver];
        const links = f.linkService;
        const lookup = links[platform.messageLookup];
        resolver.remove.fail();
        await f.client.send('messageDelete', message());
        assert.deepEqual(f.queueService.beforeChange.calls, [
            [direction, 'source', links],
        ]);
        assert.deepEqual(lookup.calls, [['source']]);
        assert.deepEqual(links.getChannelLinkById.calls, [['channel-link']]);
        assert.deepEqual(links.getGuildLinkById.calls, [['guild-link']]);
        assert.deepEqual(resolver.fetchMessage.calls, [destination]);
        assert.deepEqual(links.deleteMessageLink.calls, []);
        assert.deepEqual(f.logs(), [
            `[relay] Could not apply a ${side} delete in channel room (Error)`,
        ]);
        await f.client.send('messageDelete', message());
        assert.deepEqual(resolver.remove.calls, [[], []]);
        assert.deepEqual(links.deleteMessageLink.calls, [['pair']]);
    });
}

function typingFilterCases(platform: Platform) {
    it('skips typing in an unlinked channel', async (t) => {
        const f = await start(t, platform, { typing: true });
        const lookup = t.mock.method(
            f.linkService,
            platform.channelLookup,
            async () => null
        );
        await emitTyping(platform, f.client, 'user');
        assert.equal(lookup.mock.callCount(), 1);
        assert.equal(f.user.mock.callCount(), 0);
        assert.deepEqual(
            f[platform.destinationResolver].resolveChannel.calls,
            []
        );
        assert.deepEqual(f[platform.destinationResolver].sendTyping.calls, []);
    });
    it('skips typing in threads even with a matching link', async (t) => {
        const f = await start(t, platform, { typing: true });
        await emitTyping(platform, f.client, 'user', 'thread');
        assert.deepEqual(f[platform.destinationResolver].sendTyping.calls, []);
    });
    it('performs no typing resolution or send while Fluxer is blocked', async (t) => {
        const f = await start(t, platform, { typing: true });
        t.after(guard.markFluxerApiOk);
        guard.markFluxerApiBlocked();
        await emitTyping(platform, f.client, 'user');
        assert.equal(f.user.mock.callCount(), 0);
        assert.equal(f.channel.mock.callCount(), 0);
        assert.deepEqual(
            f[platform.destinationResolver].resolveChannel.calls,
            []
        );
        assert.deepEqual(f[platform.destinationResolver].sendTyping.calls, []);
    });
}

function typingCases(platform: Platform) {
    typingFilterCases(platform);
    it('makes no typing calls with the switch off', async (t) => {
        const f = await start(t, platform);
        assert.ok(!f.client.registrations.includes('on typingStart'));
        await f.client.send('messageCreate', platform.message());
        assert.deepEqual(f[platform.destinationResolver].sendTyping.calls, []);
    });
    it('adds typing last and relays to the linked channel without echoing bot events', async (t) => {
        const f = await start(t, platform, { typing: true, gated: true });
        assert.deepEqual(f.client.registrations, [
            'once ' + platform.ready,
            'on error',
            'on messageDelete',
            'on messageDeleteBulk',
            'on messageUpdate',
            'on messageCreate',
            'on typingStart',
        ]);
        if (platform.side === 'discord')
            assert.partialDeepStrictEqual(f.client.options, {
                intents: [
                    GatewayIntentBits.Guilds,
                    GatewayIntentBits.GuildMessages,
                    GatewayIntentBits.MessageContent,
                    GatewayIntentBits.GuildMessageTyping,
                ],
            });
        const emit = (id: string) => emitTyping(platform, f.client, id);
        const target = f[platform.destinationResolver];
        await f.gate.exclusive(platform.side, 'room', async () => {
            await emit('user');
            assert.deepEqual(target.sendTyping.calls, [[]]);
        });
        assert.deepEqual(target.resolveChannel.calls, [
            [platform.destination[1]],
        ]);
        assert.deepEqual(target.sendTyping.calls, [[]]);
        t.mock.timers.tick(8000);
        await emit('self');
        await emit('bot');
        assert.deepEqual(target.sendTyping.calls, [[]]);
        assert.deepEqual(f.queueService.submit.calls, []);
    });
}

async function emitTyping(
    platform: Platform,
    client: Gateway,
    id: string,
    channelId = 'room'
) {
    const payload =
        platform.side === 'discord'
            ? {
                  guild: { id: 'guild' },
                  channel: {
                      ...platform.message().channel,
                      id: channelId,
                      isThread: () => channelId === 'thread',
                  },
                  user: { id, bot: id === 'bot' },
              }
            : {
                  channelId,
                  guildId: 'guild',
                  userId: id,
                  timestamp: 123,
              };
    await client.send('typingStart', payload);
    await new Promise<void>((resolve) => setImmediate(resolve));
}

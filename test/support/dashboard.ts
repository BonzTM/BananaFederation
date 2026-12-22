import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import crypto from 'node:crypto';
import type { Express, RequestHandler } from 'express';
import 'express';
import 'discord.js';
import '@fluxerjs/util';
import {
    LinkService,
    alreadyLinked,
} from '../../src/modules/links/LinkService';
import { modules } from './platformFakes';

export const sessions = ['guest', 'discord', 'fluxer', 'both'] as const;
type User =
    | (typeof sessions)[number]
    | 'neither'
    | 'onlyD'
    | 'onlyF'
    | 'ownerD'
    | 'ownerF'
    | 'guildOnly'
    | 'hooksOnly';
type Options = {
    user?: User;
    address?: string;
    onSession?: () => void;
    cookie?: { originalMaxAge: number; secure: boolean };
    origin?: string | null;
    discordAt?: number | null;
    body?: unknown;
    parserError?: string;
    fail?: string;
    replaced?: 'channel' | 'guild';
    conflict?: boolean;
    loggedId?: string;
    extra?: boolean;
    offline?: boolean;
};
type Calls = unknown[][];
type RecordCall = (name: string, ...args: unknown[]) => boolean;
export const guildId = '00000000-0000-4000-8000-000000000001';
export const foreignGuild = '00000000-0000-4000-8000-000000000002';
export const channelId = '00000000-0000-4000-8000-000000000003';
export const foreignChannel = '00000000-0000-4000-8000-000000000004';
export const unknownId = '00000000-0000-4000-8000-000000000005';
export const orphanId = '00000000-0000-4000-8000-000000000006';
const pair = { id: guildId, discordGuildId: '11', fluxerGuildId: '22' };
const other = { id: foreignGuild, discordGuildId: '77', fluxerGuildId: '88' };
const row = {
    id: channelId,
    linkId: 'short',
    guildLinkId: guildId,
    discordChannelId: '31',
    fluxerChannelId: '42',
    discordWebhookId: 'd1',
    discordWebhookToken: 'fixture-d',
    fluxerWebhookId: 'f1',
    fluxerWebhookToken: 'fixture-f',
};
const rows = [
    row,
    {
        ...row,
        id: foreignChannel,
        guildLinkId: foreignGuild,
        discordChannelId: '71',
        fluxerChannelId: '82',
        discordWebhookId: 'd2',
        fluxerWebhookId: 'f2',
    },
    { ...row, id: orphanId, guildLinkId: 'missing' },
];

function services(call: RecordCall, options: Options) {
    const op =
        (name: string, result?: unknown) =>
        async (...args: unknown[]) => {
            if (call(name, ...args)) {
                if (options.conflict)
                    throw alreadyLinked(
                        'Discord',
                        name === 'createGuild' ? 'guild' : 'channel'
                    );
                if (name === 'createChannel')
                    throw Object.assign(
                        new Error('https://example.test/webhooks/D/dummyD'),
                        { token: 'dummyF', code: 'ECONNRESET' }
                    );
                throw new Error('offline');
            }
            return result;
        };
    const lookup = (name: string, items: { id: string }[]) => (id: string) =>
        op(
            name,
            items.find((x) => x.id === id || x.id.replace(/-/g, '') === id)
        )(id);
    const list = op(
        'list',
        options.extra
            ? [
                  row,
                  {
                      ...row,
                      id: 'second',
                      linkId: 'second',
                      discordChannelId: '37',
                      fluxerChannelId: '48',
                      discordWebhookId: 'd3',
                      fluxerWebhookId: 'f3',
                  },
              ]
            : [row]
    );
    const remove = removals(call, options, list);
    return {
        linkService: {
            ...remove,
            assertChannelsAvailable: op('available'),
            getAllGuildLinks: op('all', [pair, other]),
            getGuildLinkById: lookup('guild', [pair, other]),
            getChannelLinkById: lookup('channel', rows),
            getChannelLinksForDiscordGuild: list,
            createGuildLink: op('createGuild', { id: 'new' }),
            createChannelLink: op('createChannel', { id: 'new' }),
        },
        webhookService: {
            createDiscordWebhook: op('createD', { id: 'D', token: 'dummyD' }),
            createFluxerWebhook: op('createF', { id: 'F', token: 'dummyF' }),
            deleteDiscordWebhook: op('deleteD'),
            deleteFluxerWebhook: op('deleteF'),
        },
    };
}

function removals(
    call: RecordCall,
    options: Options,
    list: (id: string) => Promise<unknown>
) {
    const repos = [
        {
            findByDiscordGuildId: async () =>
                options.replaced === 'guild' ? other : pair,
            deleteById: async (id: string) => {
                if (call('removeGuild', id)) throw new Error('offline');
            },
        },
        {
            findAllByGuild: (id: string) => list(id),
            findByGuildAndLinkId: async () =>
                options.replaced === 'channel' ? rows[1] : row,
            deleteById: async (id: string) => {
                if (call('removeChannel', id)) throw new Error('offline');
            },
            deleteByGuildLinkId: async () => call('dropChannels'),
        },
        { deleteByGuildLinkId: async () => call('dropMessages') },
        {
            transaction: async (work: () => Promise<unknown>) => {
                const result = await work();
                call('commit');
                return result;
            },
        },
    ] as unknown as ConstructorParameters<typeof LinkService>;
    const service = new LinkService(...repos);
    return {
        removeGuildLinkFromDiscord:
            service.removeGuildLinkFromDiscord.bind(service),
        removeChannelLinkForDiscord:
            service.removeChannelLinkForDiscord.bind(service),
    };
}

function channels(d: boolean, extra = false) {
    const ids = d ? ['31', '33', '35'] : ['42', '44', '46'];
    return ids.slice(0, extra ? 3 : 2).map((id, position) => ({
        id,
        name: ['old', 'chat', 'news'][position],
        position,
        type: 0,
        isTextBased: () => true,
    }));
}
function clients(call: RecordCall, options: Options) {
    const discord = {
        name: 'liveD',
        channels: {
            cache: new Map(channels(true, options.extra).map((c) => [c.id, c])),
        },
    };
    const fluxer = {
        name: 'liveF',
        fetchChannels: async () => {
            if (call('fetch', '22')) throw new Error('offline');
            return channels(false, options.extra);
        },
    };
    return {
        discordClient: {
            ws: { status: 0 },
            guilds: {
                cache: new Map([
                    ['11', discord],
                    [
                        '77',
                        {
                            name: 'foreignD',
                            channels: {
                                cache: new Map([['71', { id: '71', type: 0 }]]),
                            },
                        },
                    ],
                ]),
            },
        },
        fluxerClientRef: {
            current: options.offline
                ? null
                : {
                      guilds: new Map([
                          ['22', fluxer],
                          [
                              '88',
                              {
                                  name: 'foreignF',
                                  fetchChannels: async () => [
                                      { id: '82', isTextBased: () => true },
                                  ],
                              },
                          ],
                      ]),
                      isReady: () => true,
                  },
        },
        ...statistics(call),
    };
}
function statistics(call: RecordCall) {
    const stats = (p: string, n: number) => ({
        getGuildCount: () => {
            call('guilds' + p);
            return n;
        },
        getUserCount: () => {
            call('users' + p);
            return n * 10;
        },
        getPing: () => {
            call('ping' + p);
            return n === 1 ? NaN : 20;
        },
    });
    return {
        discordStatsService: stats('D', 1),
        fluxerStatsService: stats('F', 2),
        dbStatsService: {
            getStats: async () => {
                if (call('stats')) throw new Error('offline');
                return { channelLinksCount: 3, messageLinksCount: 4 };
            },
        },
    };
}

export function identity(
    discord: boolean,
    owner = false,
    permissions = '536870944'
) {
    const id = discord ? '11' : '22';
    return {
        id: owner ? (discord ? '9' : '8') : discord ? '1' : '2',
        username: discord ? 'D' : 'F',
        avatarUrl: null,
        guilds: [{ id, name: 'member' + id, icon: null, permissions }],
    };
}
export const loginTime = 100_000_000;

function session(
    user: User,
    call: RecordCall,
    discordAt: number | null = loginTime
) {
    const bits =
        user === 'guildOnly'
            ? '32'
            : user === 'hooksOnly'
              ? '536870912'
              : undefined;
    const account = (d: boolean) => ({
        ...identity(
            d,
            user === (d ? 'ownerD' : 'ownerF'),
            user === 'neither' || user === (d ? 'onlyF' : 'onlyD') ? '0' : bits
        ),
        ...(d && discordAt === null
            ? {}
            : { loggedInAt: d ? discordAt : loginTime }),
    });
    return trackedSession(account, user, call);
}
function trackedSession(
    account: (d: boolean) => ReturnType<typeof identity>,
    user: User,
    call: RecordCall
) {
    const oauthState = new Proxy(
        { discord: 'ds', fluxer: 'fs' },
        {
            deleteProperty(target, key) {
                call('consume', key);
                return Reflect.deleteProperty(target, key);
            },
        }
    );
    return new Proxy(
        {
            discord: ['guest', 'fluxer', 'ownerF'].includes(user)
                ? undefined
                : account(true),
            fluxer: ['guest', 'discord', 'ownerD'].includes(user)
                ? undefined
                : account(false),
            cookie: {},
            oauthState,
            destroy: (done: (err?: Error) => void) =>
                done(call('destroy') ? new Error('offline') : undefined),
        },
        {
            set(target, key, value) {
                call('set', key, value);
                return Reflect.set(target, key, value);
            },
        }
    );
}

const web = '../../src/modules/web/';
function boundaries(t: TestContext, call: RecordCall, options: Options) {
    const { replace, load, logger } = modules(t);
    replace('../../src/core/config/env', {
        DISCORD_OWNER_ID: '9',
        FLUXER_OWNER_ID: '8',
        DISCORD_APP_ID: '10',
        FLUXER_APP_ID: '20',
        WEB_PUBLIC_URL: 'https://local.test',
        GIT_COMMIT: 'abc',
        REPO_URL: 'repo',
        WEB_TRUST_PROXY: false,
    });
    replace('../../src/core/util/memory', { getHeapUsageMB: () => '12' });

    replace('@fluxerjs/core', { ChannelType: { GuildCategory: 4 } });
    t.mock.method(process, 'uptime', () => 123);
    t.mock.method(crypto, 'randomBytes', (size: number) =>
        Buffer.alloc(size, 1)
    );
    const attach: RequestHandler = (req, _res, next) => {
        options.onSession?.();
        const data = session(options.user ?? 'both', call, options.discordAt);
        if (options.cookie) data.cookie = options.cookie;
        Object.assign(req, { session: data });
        next();
    };
    replace(web + 'session', { createSessionMiddleware: async () => attach });
    providers(call, replace, load);
    const app = load(web + 'app') as {
        createWebApp: (deps: object) => Promise<Express>;
    };
    return { ...app, logger };
}
function providers(
    call: RecordCall,
    replace: ReturnType<typeof modules>['replace'],
    load: ReturnType<typeof modules>['load']
) {
    for (const platform of ['discord', 'fluxer']) {
        const path = web + 'oauth/' + platform + 'OAuth';
        replace(path, {
            ...load(path),
            completeLogin: async (code: string) => {
                if (call(platform, code)) throw new Error('offline');
                return identity(platform === 'discord');
            },
        });
    }
}

// Use Node's HTTP objects for Express routing, parsing and serialization.
// Capture the final bytes without connecting the socket or starting a server.
export async function dispatch(
    app: Express,
    request: string,
    { body, origin = 'https://local.test', address = '192.0.2.1' }: Options = {}
) {
    const socket = new Socket();
    try {
        Object.defineProperty(socket, 'remoteAddress', { value: address });
        const req = requestFor(socket, request, body);
        if (origin !== null) req.headers.origin = origin;
        const res = new ServerResponse(req);
        const bytes = await new Promise<string>((resolve) => {
            res.end = ((chunk?: Buffer | string) => {
                resolve(chunk?.toString() ?? '');
                return res;
            }) as typeof res.end;
            (app as import('node:http').RequestListener)(req, res);
        });
        const json = String(res.getHeader('content-type')).includes(
            'application/json'
        );
        return [
            res.statusCode,
            json ? JSON.parse(bytes) : bytes,
            res.getHeader('location'),
            res.getHeader('retry-after'),
        ];
    } finally {
        socket.destroy();
    }
}

export function dashboard(
    t: TestContext,
    now: () => number,
    options: Options = {}
) {
    const record = () => false;
    const { createWebApp } = boundaries(t, record, options);
    return createWebApp({
        now,
        ...services(record, {}),
        ...clients(record, {}),
    });
}

export function check(
    request: string,
    options: Options,
    status: number,
    body: unknown,
    calls: Calls = [],
    location?: string
) {
    const { user = 'both', fail } = options;
    it(
        [
            request,
            user,
            options.origin === null ? 'missing origin' : options.origin,
            options.discordAt === null ? 'legacy' : options.discordAt,
            options.parserError ?? JSON.stringify(options.body),
            fail,
            options.replaced,
            options.conflict ? 'conflict' : '',
            options.extra ? 'multiple' : '',
            options.offline ? 'disconnected' : '',
            status,
        ]
            .filter(Boolean)
            .join(' '),
        async (t) => {
            const actual: Calls = [];
            const record: RecordCall = (name, ...args) => {
                actual.push([name, ...args]);
                return (
                    name === fail &&
                    actual.filter(([n]) => n === name).length === 1
                );
            };
            const { createWebApp, logger } = boundaries(t, record, options);
            const app = await createWebApp({
                now: () => loginTime,
                ...services(record, options),
                ...clients(record, options),
            });
            const response = await dispatch(app, request, options);
            assert.deepEqual(response, [status, body, location, undefined]);
            assert.deepEqual(actual, calls);
            if (options.parserError) {
                assert.deepEqual(
                    logger.entries.map((entry) => entry.meta),
                    [[{ type: options.parserError, status }]]
                );
            }
            if (options.loggedId) {
                const logs = JSON.stringify(logger.entries);
                assert.ok(logs.includes(options.loggedId));
                if (fail === 'createChannel') assert.match(logs, /ECONNRESET/);
                assert.doesNotMatch(logs, /offline|dummyD|dummyF|fixture-/);
            }
        }
    );
}
export const deletes = [
    ['deleteD', 'd1', 'fixture-d'],
    ['deleteF', 'f1', 'fixture-f'],
];
export const internal = { error: 'Internal server error' };

function requestFor(socket: Socket, request: string, body: unknown) {
    const req = new IncomingMessage(socket);
    [req.method, req.url] = request.split(' ');
    if (body !== undefined) {
        const data = Buffer.isBuffer(body)
            ? body
            : Buffer.from(JSON.stringify(body));
        req.headers['content-type'] = 'application/json';
        req.headers['content-length'] = String(data.length);
        req.push(data);
    }
    req.push(null);
    return req;
}

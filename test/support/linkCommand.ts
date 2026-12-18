import { GuildRequests } from '../../src/modules/links/commands/guildRequests';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { LinkService } from '../../src/modules/links/LinkService';
import {
    loadHandler,
    timestamp,
    error,
    denied,
    missing,
    type Platform,
} from './reportCommand';

export const success = 0x57f287;
const bridge = { id: 'G', discordGuildId: '11', fluxerGuildId: '22' };
export function sides(p: Platform) {
    const discord = p === 'Discord';
    return {
        other: discord ? ('Fluxer' as const) : ('Discord' as const),
        local: discord ? '11' : '22',
        remote: discord ? '22' : '11',
        here: discord ? '31' : '42',
        there: discord ? '42' : '31',
    };
}

export function call(
    name: string,
    args: unknown[] = [],
    result: unknown = undefined
) {
    return { args: [name, ...args], result };
}
type Step = ReturnType<typeof call>;
export function reply(description: string, color = error, at = timestamp) {
    return call('reply', [{ embeds: [{ description, color, timestamp: at }] }]);
}
export function log(text: string, message = 'offline') {
    return call('error', [text, new Error(message)]);
}
export function fail(step: Step, message = 'offline') {
    return { ...step, result: new Error(message) };
}
export function lookup(p: string, id: string, result: unknown = bridge) {
    return call('guild.findBy' + p + 'GuildId', [id], result);
}
export function current(p: Platform, result: unknown = bridge) {
    const { local } = sides(p);
    return [
        call('getGuildLinkFor' + p + 'Guild', [local]),
        lookup(p, local, result),
    ];
}
export function list(p: Platform, result: unknown) {
    const { local } = sides(p);
    return [
        call('getChannelLinksFor' + p + 'Guild', [local]),
        lookup(p, local),
        call('channel.findAllByGuild', ['G'], result),
    ];
}
export function permission(guild = false, allowed = true, user = '2') {
    return [
        call('member', [user]),
        call('has', [BigInt(guild ? 32 : 536870912)], allowed),
    ];
}
export function pair(d = '31', f = '42') {
    return {
        guildLinkId: 'G',
        discordChannelId: d,
        fluxerChannelId: f,
        discordWebhookId: 'D' + d,
        discordWebhookToken: 'd' + d,
        fluxerWebhookId: 'F' + f,
        fluxerWebhookToken: 'f' + f,
    };
}
export function writes(d = '31', f = '42') {
    const data = pair(d, f);
    return [
        call('assertChannelsAvailable', [d, f]),
        call('channel.findByDiscordChannelId', [d], null),
        call('channel.findByFluxerChannelId', [f], null),
        call(
            'createDiscordWebhook',
            [d, 'BananaFederation · Fluxer bridge for ' + d],
            { id: 'D' + d, token: 'd' + d }
        ),
        call(
            'createFluxerWebhook',
            [f, 'BananaFederation · Discord bridge for ' + f],
            { id: 'F' + f, token: 'f' + f }
        ),
        call('createChannelLink', [data]),
        call('channel.findByDiscordChannelId', [d], null),
        call('channel.findByFluxerChannelId', [f], null),
        call('channel.create', [data]),
    ];
}

export const rollback = [
    call('deleteDiscordWebhook', ['D31', 'd31']),
    call('deleteFluxerWebhook', ['F42', 'f42']),
];
export function linkFailure(index: number) {
    const failure = failureAt(writes(), index);
    if (index > 3)
        failure.steps.push(...rollback.slice(0, index === 4 ? 1 : 2));
    return failure;
}

const remoteGuild = Symbol('remote guild');
export function fetchRemote(id: string) {
    return call('fetchGuild', [id], remoteGuild);
}
type RecordCall = (name: string, ...args: unknown[]) => unknown;
// Each step scripts a return value. Compare the independent call trace after
// dispatch so a handler's catch block cannot swallow an assertion failure.
function fake(record: RecordCall, prefix = '') {
    return new Proxy(
        {},
        {
            get:
                (_, name) =>
                async (...args: unknown[]) =>
                    record(prefix + String(name), ...args),
        }
    );
}
function service(record: RecordCall) {
    const repos = [
        fake(record, 'guild.'),
        fake(record, 'channel.'),
        fake(record, 'message.'),
        {
            transaction: async (work: (tx: string) => Promise<unknown>) => {
                record('begin');
                const result = await work('tx').catch((error) => {
                    record('rollback');
                    throw error;
                });
                record('commit');
                return result;
            },
        },
    ] as unknown as ConstructorParameters<typeof LinkService>;
    return new Proxy(new LinkService(...repos), {
        get(target, key) {
            const method = Reflect.get(target, key);
            return (...args: unknown[]) => {
                record(String(key), ...structuredClone(args));
                return Reflect.apply(method, target, args);
            };
        },
    });
}

interface Context {
    captureCode?: (code: string) => void;
    dm?: boolean;
    user?: string;
    guildId?: string;
    uncached?: boolean;
    channelId?: string;
    thread?: boolean;
    rejects?: string;
}
function invocation(record: RecordCall, p: Platform, options: Context) {
    const { local, here } = sides(p);
    const fetch = async (...args: unknown[]) => {
        const result = record('member', ...args);
        return result === null
            ? null
            : { permissions: { has: (flag: bigint) => record('has', flag) } };
    };
    const guild = options.dm
        ? null
        : {
              members: { fetch },
              fetchMember: fetch,
              ownerId: '9',
              channels: { fetch: async () => record('discordChannels') },
              fetchChannels: async () => record('fluxerChannels'),
          };
    return {
        guild: options.uncached ? null : guild,
        guildId: options.dm ? null : (options.guildId ?? local),
        resolveGuild: async () => {
            record('resolveGuild');
            return guild;
        },
        inGuild: () => !!guild,
        channelId: options.channelId ?? here,
        channel: { isThread: () => options.thread ?? false },
        author: {
            id: options.user ?? '2',
            username: 'Sam',
            avatarURL: () => 'https://example.org/icon.png',
            displayAvatarURL: () => 'https://example.org/icon.png',
        },
        reply: async (...args: unknown[]) =>
            record('reply', ...JSON.parse(JSON.stringify(args))),
        react: async (...args: unknown[]) => record('react', ...args),
        delete: async (...args: unknown[]) => record('delete', ...args),
    };
}

function captureRequestCode(actual: unknown[]) {
    let code = '';
    const last = actual[actual.length - 1] as
        | [string, { embeds?: { description: string }[] }]
        | undefined;
    const embed = last?.[0] === 'reply' ? last[1].embeds?.[0] : undefined;
    if (embed)
        embed.description = embed.description.replace(
            /link accept ([A-HJKMNP-Z2-9]{8})`/,
            (_, value) => {
                code = value;
                return 'link accept CODE`';
            }
        );
    return code;
}

export function driver(
    t: TestContext,
    p: Platform,
    command: 'Link' | 'Unlink' | 'Autolink',
    footer = false,
    enableTimers = true,
    requests = new GuildRequests(() => Date.now())
) {
    const actual: unknown[] = [];
    let expected: Step[] = [];
    const record: RecordCall = (name, ...args) => {
        const step = expected[actual.length];
        actual.push([name, ...args]);
        if (step?.result instanceof Error) throw step.result;
        if (step?.result === remoteGuild)
            return {
                channels: { fetch: async () => record('discordChannels') },
                fetchChannels: async () => record('fluxerChannels'),
            };
        return step?.result;
    };
    const logger = {
        error: (...args: unknown[]) => record('error', ...args),
        warn: (...args: unknown[]) => record('warn', ...args),
    };
    const Handler = loadHandler(t, p, command, { footer }, logger);
    if (enableTimers)
        t.mock.timers.enable({
            apis: ['Date', 'setTimeout'],
            now: Date.parse(timestamp),
        });
    const handler = new Handler(
        {},
        service(record),
        fake(record),
        fake(record),
        requests
    );
    return async (input: string, steps: Step[], options: Context = {}) => {
        actual.length = 0;
        expected = steps;
        const run = handler.handleCommand(
            {
                ...invocation(record, p, options),
                content: ('!b ' + command.toLowerCase() + ' ' + input).trim(),
            },
            command.toLowerCase(),
            ...(input ? input.split(' ') : [])
        );
        if (options.rejects)
            await assert.rejects(run, { message: options.rejects });
        else await run;
        const code = captureRequestCode(actual);
        assert.deepEqual(
            actual,
            expected.map((step) => step.args)
        );
        options.captureCode?.(code);
    };
}

export function memberFailures(p: Platform) {
    return [
        {
            label: 'missing member',
            steps: [call('member', ['2'], null), reply(missing)],
        },
        {
            label: 'member fetch rejects',
            steps: [
                fail(call('member', ['2'])),
                ...(p === 'Fluxer'
                    ? [log('Error fetching member for FluxerCommandHandler:')]
                    : []),
                reply(missing),
            ],
        },
        {
            label: 'DM',
            options: { dm: true },
            steps: [
                ...(p === 'Fluxer'
                    ? [
                          call('resolveGuild'),
                          call('warn', [
                              'Could not resolve Fluxer guild null for member lookup',
                          ]),
                      ]
                    : []),
                reply(missing),
            ],
        },
    ];
}

function expiryTests(
    p: Platform,
    command: 'Link' | 'Unlink',
    title: string,
    id: string,
    start: Step[],
    none: Step,
    denial: Step[]
) {
    it(title + 'isolates authors and expires after five minutes', async (t) => {
        const run = driver(t, p, command);
        await run(id, start);
        await run('confirm', [none], { user: '3' });
        t.mock.timers.tick(300000);
        t.mock.timers.setTime(Date.parse(timestamp));
        await run('confirm', [none]);
    });
    it(
        title + 'survives another author until just before expiry',
        async (t) => {
            const run = driver(t, p, command);
            await run(id, start);
            await run('confirm', [none], { user: '3' });
            t.mock.timers.tick(299999);
            t.mock.timers.setTime(Date.parse(timestamp));
            await run('confirm', denial);
        }
    );
}

function permissionTests(
    p: Platform,
    command: 'Link' | 'Unlink',
    guild: boolean,
    reads: Step[],
    prompt: Step,
    title: string,
    id: string,
    refusal: Step,
    none: Step
) {
    it(
        title + 'denies even the configured owner after detection',
        async (t) => {
            const run = driver(t, p, command);
            await run(
                id,
                [...reads, ...permission(guild, false, '1'), refusal],
                { user: '1' }
            );
            await run('confirm', [none], { user: '1' });
        }
    );
    it(
        title + 'rechecks permission and consumes denied confirmation',
        async (t) => {
            const run = driver(t, p, command);
            await run(id, [...reads, ...permission(guild), prompt]);
            await run('confirm', [...permission(guild, false), refusal]);
            await run('confirm', [none]);
        }
    );
}

function pendingTests(
    p: Platform,
    command: 'Link' | 'Unlink',
    guild: boolean,
    reads: Step[],
    prompt: Step,
    confirmed: Step[]
) {
    const { remote, there } = sides(p);
    const id = guild ? remote : there;
    const name = command.toLowerCase();
    const title = p + ' ' + name + (guild ? ' guild ' : ' channel ');
    const none = reply(
        'No pending ' + name + ' action. Run `!b ' + name + ' <id>` first.'
    );
    const refusal = reply(
        guild
            ? 'You need the `Manage Guild` permission to use this command.'
            : denied
    );
    permissionTests(p, command, guild, reads, prompt, title, id, refusal, none);
    expiryTests(
        p,
        command,
        title,
        id,
        [...reads, ...permission(guild), prompt],
        none,
        [...permission(guild, false), refusal]
    );
    it(title + 'keeps pending action if sending prompt fails', async (t) => {
        const run = driver(t, p, command);
        await run(id, [...reads, ...permission(guild), fail(prompt)], {
            rejects: 'offline',
        });
        await run('confirm', [...permission(guild, false), refusal]);
    });
    for (const scenario of memberFailures(p)) {
        it(title + scenario.label, async (t) => {
            const run = driver(t, p, command);
            await run(id, [...reads, ...permission(guild), prompt]);
            await run(
                'confirm',
                scenario.options?.dm ? [none] : scenario.steps,
                scenario.options
            );
            if (scenario.options?.dm) await run('confirm', confirmed);
        });
    }
}

export function confirmationTests(
    p: Platform,
    command: 'Link' | 'Unlink',
    guild: boolean,
    reads: Step[],
    prompt: Step,
    operations: Step[],
    done: Step,
    failures: { label: string; steps: Step[]; message?: string }[]
) {
    pendingTests(p, command, guild, reads, prompt, [
        ...permission(guild),
        ...operations,
        done,
    ]);
    const { remote, there } = sides(p);
    const id = guild ? remote : there;
    const kind = guild ? 'guild' : 'channel';
    const name = command.toLowerCase();
    const title = p + ' ' + name + ' ' + kind + ' ';
    const prepare = async (t: TestContext) => {
        const run = driver(t, p, command);
        await run(id + ' extra', [...reads, ...permission(guild), prompt], {
            thread: true,
        });
        return run;
    };
    it(title + 'confirms once even from a different channel', async (t) => {
        const run = await prepare(t);
        await run('CONFIRM', [...permission(guild), ...operations, done], {
            channelId: '88',
        });
        await run('confirm', [
            reply(
                'No pending ' +
                    name +
                    ' action. Run `!b ' +
                    name +
                    ' <id>` first.'
            ),
        ]);
    });
    isolationTest(title, p, command, prepare, [
        ...permission(guild),
        ...operations,
        done,
    ]);
    confirmationFailures(
        prepare,
        title,
        command,
        kind,
        operations,
        done,
        failures
    );
}

function isolationTest(
    title: string,
    p: Platform,
    command: 'Link' | 'Unlink',
    prepare: (t: TestContext) => Promise<ReturnType<typeof driver>>,
    confirmed: Step[]
) {
    it(
        title +
            'isolates commands and platforms for the same user and guild ID',
        async (t) => {
            const run = await prepare(t);
            const alternate = command === 'Link' ? 'Unlink' : 'Link';
            for (const [platform, cmd] of [
                [p, alternate],
                [sides(p).other, command],
            ] as const) {
                await t.test(platform + cmd, async (child) => {
                    const other = driver(child, platform, cmd, false, false);
                    const verb = cmd.toLowerCase();
                    await other(
                        'confirm',
                        [
                            reply(
                                'No pending ' +
                                    verb +
                                    ' action. Run `!b ' +
                                    verb +
                                    ' <id>` first.'
                            ),
                        ],
                        { guildId: sides(p).local }
                    );
                });
            }
            await run('confirm', confirmed);
        }
    );
}

function confirmationFailures(
    prepare: (t: TestContext) => Promise<ReturnType<typeof driver>>,
    title: string,
    command: string,
    kind: string,
    operations: Step[],
    done: Step,
    failures: { label: string; steps: Step[]; message?: string }[]
) {
    const name = command.toLowerCase();
    const guild = kind === 'guild';
    it(
        title + 'propagates a rejected error reply before logging',
        async (t) => {
            const run = await prepare(t);
            const failure = failures[0];
            await run(
                'confirm',
                [
                    ...permission(guild),
                    ...failure.steps,
                    fail(
                        reply('Failed to ' + name + ' ' + kind + ': offline'),
                        'reply failed'
                    ),
                ],
                { rejects: 'reply failed' }
            );
        }
    );
    for (const { label, steps, message = 'offline' } of [
        ...failures,
        {
            label: 'success reply fails after writes',
            steps: [...operations, fail(done)],
        },
    ]) {
        it(title + label, async (t) => {
            const run = await prepare(t);
            await run('confirm', [
                ...permission(guild),
                ...steps,
                reply('Failed to ' + name + ' ' + kind + ': ' + message),
                log(command + ' ' + kind + ' failed:', message),
            ]);
        });
    }
}

export function failureAt(steps: Step[], index: number) {
    return {
        label: String(steps[index].args[0]) + ' fails',
        steps: [...steps.slice(0, index), fail(steps[index])],
    };
}

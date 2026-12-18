import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import {
    denied,
    footer,
    info,
    missing,
    notice,
    platforms,
    report,
    selfHosted,
    timestamp,
    unavailable,
    warning,
    type Invocation,
    type Platform,
} from '../../support/reportCommand';

const bridge = { discordGuildId: '11', fluxerGuildId: '22' };
const absent = { discordGuildId: '33', fluxerGuildId: '44' };
const server = '12345678901234567';
const remote = '12345678901234567890';
const special = 'a](url) *bold* _x_ ' + 'z'.repeat(120);

function channel(n: number, name: string | null | Error, type = 0) {
    return {
        discordChannelId: String(100 + n),
        fluxerChannelId: String(200 + n),
        linkId: 'L' + n,
        name,
        type,
    };
}
const mixed = [
    channel(4, 'text'),
    channel(1, 'forum', 15),
    channel(3, 'voice', 2),
    channel(2, 'thread', 11),
    channel(6, null),
    channel(5, new Error('forbidden')),
    channel(7, special),
];

interface Options extends Invocation {
    rows?: ReadonlyArray<(typeof mixed)[number]>;
    count?: number;
    none?: boolean;
    failure?: boolean;
    arg?: string;
}

function services(
    platform: Platform,
    { rows = mixed, count, none, failure }: Options
) {
    const discord = platform === 'Discord';
    const local = discord ? '11' : '22';
    const find = async (id: string, here: boolean) => {
        if (failure) return unavailable();
        if (none) return null;
        if (here && id === local) return bridge;
        if (id === (here ? server : remote))
            return {
                ...bridge,
                [here === discord ? 'discordGuildId' : 'fluxerGuildId']: id,
            };
        return null;
    };
    const channels = async (id: string) =>
        id === local || id === server ? rows : [];
    const links = {
        getAllGuildLinks: async () =>
            failure
                ? unavailable()
                : none
                  ? []
                  : count
                    ? Array(count).fill(absent)
                    : [bridge, absent],
        getGuildLinkForDiscordGuild: (id: string) => find(id, discord),
        getGuildLinkForFluxerGuild: (id: string) => find(id, !discord),
        [`getChannelLinksFor${platform}Guild`]: channels,
    };
    const client = {
        guilds: {
            fetch: async (id: string) =>
                id === local || id === server
                    ? { name: 'Home' }
                    : unavailable(),
        },
    };
    return [client, links, resolver(platform, rows)];
}

function resolver(
    platform: Platform,
    rows: ReadonlyArray<(typeof mixed)[number]>
) {
    const discord = platform === 'Discord';
    return {
        fetchGuild: async (id: string) =>
            ['11', '22', remote].includes(id) ? { name: 'Away' } : null,
        fetchChannel: async (guild: string, id: string) => {
            const row = rows.find(
                (r) => (discord ? r.fluxerChannelId : r.discordChannelId) === id
            );
            if (row?.name instanceof Error) throw row.name;
            return row?.name == null
                ? null
                : { name: row.name, type: row.type };
        },
    };
}

function expected(platform: Platform) {
    const discord = platform === 'Discord';
    const other = discord ? 'Fluxer' : 'Discord';
    const local = discord ? '11' : '22';
    const away = discord ? '22' : '11';
    const origin = discord ? 'https://web.fluxer.app' : 'https://discord.com';
    function line(
        n: number,
        name: string,
        owner = false,
        guild = away,
        base = origin
    ) {
        const left = (discord ? 100 : 200) + n;
        const right = (discord ? 200 : 100) + n;
        const suffix = owner ? ' | `L' + n + '`' : '';
        return `<#${left}> ←→ [#${name}](${base}/channels/${guild}/${right})${suffix}\n  └ \`${left}\` · \`${right}\``;
    }
    return {
        line,
        away,
        origin,
        title: `${platform} ↔ ${other} | Linked Channels`,
        heading: (home = local, there = away) =>
            `${platform}: Home (${home}) | ${other}: Away (${there})`,
        fallback: discord
            ? 'Discord: 33 (33) | Fluxer: 44 (44)'
            : 'Fluxer: 44 (44) | Discord: 33 (33)',
    };
}

const empty = '*(no channel links)*';
function embed(title: string, description: string) {
    return { title, description, color: info, timestamp };
}

for (const platform of platforms) {
    const { line, title, heading, fallback, away, origin } = expected(platform);
    async function list(t: TestContext, options: Options = {}) {
        const command = report(
            t,
            platform,
            'List',
            options,
            services(platform, options),
            ...(options.arg ? [options.arg] : [])
        );
        await command.run();
        return command.output();
    }

    it(
        platform +
            ' lists mixed channel types in repository order with raw names and ID fallbacks',
        async (t) => {
            const description = [
                line(4, 'text'),
                line(1, 'forum'),
                line(3, 'voice'),
                line(2, 'thread'),
                line(6, platform === 'Discord' ? '206' : '106'),
                line(5, platform === 'Discord' ? '205' : '105'),
                line(7, special),
            ].join('\n\n');
            assert.deepEqual(await list(t, { footer: true }), [
                {
                    reply: {
                        embeds: [
                            {
                                ...embed(title, description),
                                footer: footer(platform, 'list'),
                            },
                        ],
                    },
                },
            ]);
        }
    );

    for (const [label, options, result] of [
        [
            'missing bridge',
            { none: true },
            notice('No guild bridge found for this server.', warning),
        ],
        [
            'empty bridge',
            { rows: [] },
            notice('No channel links found for this server.', warning),
        ],
        ['DM', { dm: true }, notice('This command must be used in a server.')],
        ['permission denied', { member: 'denied' }, notice(denied)],
        ['missing member', { member: 'null' }, notice(missing)],
        ['failed member lookup', { member: 'throws' }, notice(missing)],
        [
            'restricted all',
            { arg: 'ALL' },
            notice('You do not have permission to use this command.'),
        ],
        [
            'no bridges',
            { owner: true, arg: 'all', none: true },
            notice('No guild bridges configured.', warning),
        ],
        [
            'unknown ID',
            { owner: true, arg: server, none: true },
            notice(
                `No guild bridge found for server ID \`${server}\`.`,
                warning
            ),
        ],
        [
            'local error',
            { failure: true },
            notice('Failed to list channel links: offline'),
        ],
        [
            'all error',
            { failure: true, owner: true, arg: 'all' },
            notice('Failed to list all links: offline'),
        ],
        [
            'ID error',
            { failure: true, owner: true, arg: server },
            notice(`Failed to list links for server \`${server}\`: offline`),
        ],
    ] as const) {
        it(platform + ' list ' + label, async (t) =>
            assert.deepEqual(await list(t, { ...options }), result)
        );
    }

    for (const arg of ['unknown', server, server.slice(1), remote + '0']) {
        it(
            platform + ' falls through to the local list for ' + arg,
            async (t) => {
                const options = {
                    arg,
                    owner: arg !== server,
                    rows: [mixed[0]],
                };
                assert.deepEqual(await list(t, options), [
                    { reply: { embeds: [embed(title, line(4, 'text'))] } },
                ]);
            }
        );
    }

    for (const arg of ['all', server]) {
        it(platform + ' reports closed DMs for ' + arg, async (t) => {
            assert.deepEqual(
                await list(t, { owner: true, arg, closed: true }),
                notice('Could not send DM — ensure your DMs are open.')
            );
        });
    }

    it(platform + ' sends a DM for an empty owner ID lookup', async (t) => {
        assert.deepEqual(
            await list(t, { owner: true, arg: server, rows: [] }),
            [{ dm: { embeds: [embed(heading(server), empty)] } }]
        );
    });

    it(platform + ' resolves the opposite server ID in DMs', async (t) => {
        const options = {
            arg: remote,
            owner: true,
            dm: true,
            rows: [mixed[1]],
        };
        assert.deepEqual(await list(t, options), [
            {
                reply: {
                    embeds: [
                        embed(
                            heading(undefined, remote),
                            line(1, 'forum', true, remote)
                        ),
                    ],
                },
            },
        ]);
    });

    for (const dm of [false, true]) {
        it(
            platform +
                ' lists all bridges including inaccessible guilds from ' +
                (dm ? 'DM' : 'server'),
            async (t) => {
                const options = {
                    arg: 'All',
                    owner: true,
                    dm,
                    footer: true,
                    hostedElsewhere: true,
                    rows: mixed.slice(0, 2),
                };
                const base = platform === 'Discord' ? selfHosted : origin;
                const description = [
                    line(4, 'text', true, away, base),
                    line(1, 'forum', true, away, base),
                ].join('\n\n');
                const embeds = [
                    { title: heading(), description, color: info },
                    {
                        ...embed(fallback, empty),
                        footer: footer(platform, 'list All'),
                    },
                ];
                assert.deepEqual(await list(t, options), [
                    { [dm ? 'reply' : 'dm']: { embeds } },
                ]);
            }
        );
    }

    it(
        platform + ' starts a second embed when the next row would reach 4093',
        async (t) => {
            const width = platform === 'Discord' ? 84 : 87;
            const rows = Array.from({ length: 26 }, (_, n) =>
                channel(n, 'y'.repeat(width + (n === 0 ? 13 : 0)))
            );
            const lines = rows.map((row, n) => line(n, String(row.name)));
            assert.equal(lines.join('\n\n').length, 4093);
            assert.deepEqual(await list(t, { rows }), [
                {
                    reply: {
                        embeds: [
                            {
                                title,
                                description: lines.slice(0, 25).join('\n\n'),
                                color: info,
                            },
                            { description: lines[25], color: info, timestamp },
                        ],
                    },
                },
            ]);
        }
    );

    it(
        platform + ' keeps empty owner results private when DMs are closed',
        async (t) => {
            assert.deepEqual(
                await list(t, {
                    owner: true,
                    arg: server,
                    rows: [],
                    closed: true,
                }),
                notice('Could not send DM — ensure your DMs are open.')
            );
        }
    );
    it(
        platform + ' replies in the existing DM for empty owner results',
        async (t) => {
            assert.deepEqual(
                await list(t, { owner: true, arg: server, rows: [], dm: true }),
                [{ reply: { embeds: [embed(heading(server), empty)] } }]
            );
        }
    );
    for (const total of [6000, 6001]) {
        it(
            platform + ' counts titles and footer at ' + total + ' characters',
            async (t) => {
                const fixed =
                    title.length + footer(platform, 'list').text.length;
                // Two pages with 40 rows in total have 38 two-character separators.
                const available = total - fixed - 76;
                const rows = Array.from({ length: 40 }, (_, n) => {
                    const width =
                        Math.floor(available / 40) + Number(n < available % 40);
                    return channel(n, 'x'.repeat(width - line(n, '').length));
                });
                const messages = (await list(t, { rows, footer: true })) as {
                    reply: { embeds: { description: string }[] };
                }[];
                assert.equal(messages.length, total === 6000 ? 1 : 2);
                const pages = messages.flatMap((m) => m.reply.embeds);
                assert.equal(pages.length, 2);
                assert.equal(
                    fixed +
                        pages[0].description.length +
                        pages[1].description.length,
                    total
                );
            }
        );
    }
    for (const count of [11, 101]) {
        it(
            platform + ' bounds list all with ' + count + ' bridges',
            async (t) => {
                const messages = (await list(t, {
                    owner: true,
                    arg: 'all',
                    count,
                })) as { dm: { embeds: { description: string }[] } }[];
                assert.equal(messages.length, count === 11 ? 2 : 10);
                assert.ok(messages.every((m) => m.dm.embeds.length <= 10));
                assert.equal(
                    messages[messages.length - 1].dm.embeds[0].description,
                    count === 11
                        ? empty
                        : 'List truncated at 10 messages. Some links are omitted.'
                );
            }
        );
    }
    for (const arg of [undefined, server, 'all']) {
        it(
            platform +
                ' chunks ' +
                (arg ?? 'local') +
                ' at exactly 4092 and keeps the overflow row intact',
            async (t) => {
                const owner = !!arg;
                // 26 rows of 155 characters, 25 separators and 12 extra characters.
                const width =
                    (platform === 'Discord' ? 84 : 87) - (owner ? 8 : 0);
                const rows = Array.from({ length: 53 }, (_, n) =>
                    channel(
                        n,
                        'x'.repeat(
                            width +
                                (owner && n < 10 ? 1 : 0) +
                                (n % 26 === 0 ? 12 : 0)
                        )
                    )
                );
                const lines = rows.map((r, n) =>
                    line(n, String(r.name), owner)
                );
                const first = lines.slice(0, 26).join('\n\n');
                assert.equal(first.length, 4092);
                const embeds = [
                    {
                        title: owner
                            ? heading(arg === server ? server : undefined)
                            : title,
                        description: first,
                        color: info,
                    },
                    {
                        description: lines.slice(26, 52).join('\n\n'),
                        color: info,
                    },
                    { description: lines[52], color: info },
                    ...(arg === 'all'
                        ? [{ title: fallback, description: empty, color: info }]
                        : []),
                ];
                Object.assign(embeds[embeds.length - 1], {
                    timestamp,
                    footer: footer(platform, 'list' + (arg ? ' ' + arg : '')),
                });
                assert.deepEqual(
                    await list(t, { arg, owner, rows, footer: true }),
                    [embeds.slice(0, 1), embeds.slice(1)].map((batch) => ({
                        [owner ? 'dm' : 'reply']: { embeds: batch },
                    }))
                );
            }
        );
    }
}

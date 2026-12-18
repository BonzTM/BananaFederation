import assert from 'node:assert/strict';
import { GuildRequests } from '../../../src/modules/links/commands/guildRequests';
import { it, type TestContext } from 'node:test';
import { platforms, warning, timestamp } from '../../support/reportCommand';
import {
    call,
    confirmationTests,
    current,
    driver,
    fail,
    failureAt,
    log,
    linkFailure,
    rollback,
    lookup,
    memberFailures,
    permission,
    reply,
    sides,
    success,
    writes,
} from '../../support/linkCommand';

function usage(other: string) {
    return reply(
        'Usage: `!b link <id>`\n> Provide a ' +
            other +
            ' guild ID to bridge servers, or a ' +
            other +
            ' channel ID to bridge channels.\n> Servers: Manage Guild on both sides. Run `!b link accept <code>` in the target server within 10 minutes.\n> Channels: run `!b link confirm`.'
    );
}
for (const p of platforms) {
    const { other, remote, there, here } = sides(p);
    const lower = other.toLowerCase();
    const check = call('canPreviewGuild', [p, sides(p).local, remote]);
    const guildReads = [
        call('fetchGuild', [remote], { name: 'North' }),
        check,
        lookup(other, remote, null),
    ];
    const guildPrompt = reply(
        'Found ' +
            other +
            ' guild **North**.\nSomeone with Manage Guild in that server must run `!b link accept CODE` there within 10 minutes.',
        warning
    );
    it(p + ' cannot confirm a guild locally', async (t) => {
        const run = driver(t, p, 'Link');
        await run(remote, [...guildReads, ...permission(true), guildPrompt]);
        await run('confirm', [
            reply('No pending link action. Run `!b link <id>` first.'),
        ]);
    });
    const guildWrites = [
        call('createGuildLink', ['11', '22']),
        lookup('Discord', '11', null),
        lookup('Fluxer', '22', null),
        call('guild.create', ['11', '22']),
    ];
    const source = sides(p).local;
    const fetchSource = call('fetchGuild', [source], { name: 'South' });
    const successReply = (name: string) =>
        reply(
            'This ' +
                other +
                ' server is now bridged with ' +
                p +
                ' guild ' +
                name +
                '.\nUse `!b link <' +
                p.toLowerCase() +
                '-channel-id>` in any channel to start linking channels.',
            success
        );
    const guildDone = successReply('**South**');
    const invalid = reply('Invalid or expired link code.');
    const refused = reply(
        'You need the `Manage Guild` permission to use this command.'
    );
    function flow(t: TestContext) {
        let now = 0;
        const requests = new GuildRequests(() => now);
        const run = driver(t, p, 'Link', false, true, requests);
        const accept = driver(t, other, 'Link', false, false, requests);
        const request = async () => {
            let code = '';
            await run(
                remote,
                [...guildReads, ...permission(true), guildPrompt],
                {
                    captureCode: (value) => {
                        code = value;
                    },
                }
            );
            return code;
        };
        return {
            requests,
            run,
            accept,
            request,
            advance: (ms: number) => {
                now += ms;
            },
        };
    }
    it(
        p + ' needs Manage Guild on both sides and consumes only in the target',
        async (t) => {
            const { run, accept, request } = flow(t);
            await run(remote, [
                ...guildReads,
                ...permission(true, false),
                refused,
            ]);
            const action = 'accept ' + (await request());
            await accept(action, [...permission(true, false), refused]);
            await accept(action, [...permission(true), invalid], {
                guildId: '99',
            });
            await run(action, [...permission(true), invalid], {
                guildId: remote,
            });
            await accept(action, [
                ...permission(true),
                ...guildWrites,
                fetchSource,
                guildDone,
            ]);
            await accept(action, [...permission(true), invalid]);
        }
    );
    for (const scenario of memberFailures(other)) {
        it(
            other + ' refuses guild acceptance on ' + scenario.label,
            async (t) => {
                const { accept, request } = flow(t);
                const action = 'accept ' + (await request());
                await accept(action, scenario.steps, scenario.options);
                await accept(action, [
                    ...permission(true),
                    ...guildWrites,
                    fetchSource,
                    guildDone,
                ]);
            }
        );
    }
    it(
        p + ' accepts just before expiry with a different administrator',
        async (t) => {
            const { accept, request, advance } = flow(t);
            const action = 'ACCEPT ' + (await request());
            advance(599999);
            await accept(
                action,
                [
                    ...permission(true, true, '3'),
                    ...guildWrites,
                    fetchSource,
                    guildDone,
                ],
                { user: '3' }
            );
        }
    );
    it(p + ' refuses owner bypass on the requesting side', async (t) => {
        const { run } = flow(t);
        await run(
            remote,
            [...guildReads, ...permission(true, false, '1'), refused],
            { user: '1' }
        );
    });
    it(p + ' rejects missing or extra acceptance arguments', async (t) => {
        const { accept, request } = flow(t);
        const action = 'accept ' + (await request());
        await accept('accept', [...permission(true), usage(p)]);
        await accept(action + ' extra', [...permission(true), usage(p)]);
        await accept(action, [
            ...permission(true),
            ...guildWrites,
            fetchSource,
            guildDone,
        ]);
    });
    it(other + ' trims and accepts lowercase codes', async (t) => {
        const { accept, request } = flow(t);
        const code = await request();
        await accept('accept \t' + code.toLowerCase() + '\t', [
            ...permission(true),
            ...guildWrites,
            fetchSource,
            guildDone,
        ]);
    });
    it(
        other + ' shows usage for malformed codes without spending attempts',
        async (t) => {
            const { accept, request } = flow(t);
            const code = await request();
            for (const bad of [
                'short',
                'ABCDEFGH2',
                'ABCDEFG0',
                'ABCDEFGI',
                'ABCDEFG!',
            ]) {
                await accept('accept ' + bad, [...permission(true), usage(p)]);
            }
            await accept('accept ' + code, [
                ...permission(true),
                ...guildWrites,
                fetchSource,
                guildDone,
            ]);
        }
    );
    for (const result of [null, new Error('unavailable')]) {
        it(
            other +
                ' shows the source ID when lookup ' +
                (result ? 'fails' : 'misses'),
            async (t) => {
                const { accept, request } = flow(t);
                await accept('accept ' + (await request()), [
                    ...permission(true),
                    ...guildWrites,
                    { ...fetchSource, result },
                    successReply('`' + source + '`'),
                ]);
            }
        );
    }
    it(p + ' isolates failure windows by accepting guild', async (t) => {
        const { accept, request } = flow(t);
        const action = 'accept ' + (await request());
        for (let i = 0; i < 5; i++)
            await accept(action, [...permission(true), invalid], {
                guildId: '99',
            });
        await accept(action, [
            ...permission(true),
            ...guildWrites,
            fetchSource,
            guildDone,
        ]);
    });
    it(p + ' consumes a code even if the success reply fails', async (t) => {
        const { accept, request } = flow(t);
        const action = 'accept ' + (await request());
        await accept(
            action,
            [...permission(true), ...guildWrites, fetchSource, fail(guildDone)],
            { rejects: 'offline' }
        );
        await accept(action, [...permission(true), invalid]);
    });
    it(p + ' replaces and expires requests at ten minutes', async (t) => {
        const { accept, request, advance } = flow(t);
        const first = await request();
        const next = await request();
        assert.notEqual(first, next);
        await accept('accept ' + first, [...permission(true), invalid]);
        advance(600000);
        await accept('accept ' + next, [...permission(true), invalid]);
    });
    it(
        p +
            ' blocks even valid codes after five failures until the window ends',
        async (t) => {
            const { accept, request, advance } = flow(t);
            for (let i = 0; i < 5; i++)
                await accept('accept ABCDEFGH', [...permission(true), invalid]);
            advance(1);
            const action = 'accept ' + (await request());
            await accept(action, [...permission(true), invalid]);
            advance(599999);
            await accept(action, [
                ...permission(true),
                ...guildWrites,
                fetchSource,
                guildDone,
            ]);
        }
    );
    const channelReads = [
        call('fetchGuild', [there], null),
        ...current(p),
        call('fetchChannel', [remote, there], { name: 'news' }),
    ];
    const destination = p === 'Discord' ? '<#' + here + '>' : 'this channel';
    const channelPrompt = (name: string) =>
        reply(
            'Found ' +
                other +
                ' channel **#' +
                name +
                '**.\nRun `!b link confirm` to link ' +
                destination +
                ' to it.',
            warning
        );
    const channelDone = reply(
        p === 'Discord'
            ? 'Linked <#31> ↔ **#news** successfully.'
            : 'Linked this channel ↔ **#news** on Discord successfully.',
        success
    );
    const channelWrites = [...current(p), ...writes()];
    function duplicate(guild: boolean, side: string, index: number) {
        const steps = guild ? guildWrites : channelWrites;
        const message =
            side + (guild ? ' guild' : ' channel') + ' already linked';
        return {
            label: message,
            steps: [
                ...steps.slice(0, index),
                { ...steps[index], result: { id: 'taken' } },
            ],
            message,
        };
    }
    for (const failure of [
        ...[1, 2, 3].map((i) => ({
            ...failureAt(guildWrites, i),
            message: 'offline',
        })),
        duplicate(true, 'Discord', 1),
        duplicate(true, 'Fluxer', 2),
    ]) {
        it(p + ' acceptance checks ' + failure.label, async (t) => {
            const { accept, request } = flow(t);
            const action = 'accept ' + (await request());
            await accept(action, [
                ...permission(true),
                ...failure.steps,
                reply('Failed to link guild: ' + failure.message),
                log('Link guild failed:', failure.message),
            ]);
            await accept(action, [...permission(true), invalid]);
        });
    }
    confirmationTests(
        p,
        'Link',
        false,
        channelReads,
        channelPrompt('news'),
        channelWrites,
        channelDone,
        [
            ...[3, 4, 1, 2, 8, 6, 7].map((i) => {
                const failure = linkFailure(i);
                if (i > 5 && i < 8) failure.label += ' during write';
                failure.steps.unshift(...current(p));
                return failure;
            }),
            duplicate(false, 'Discord', 3),
            duplicate(false, 'Fluxer', 4),
        ]
    );

    it(
        p +
            ' link gives identical misses for foreign and unknown guilds when bridged',
        async (t) => {
            const run = driver(t, p, 'Link');
            const id = '99';
            const miss = [
                ...current(p),
                call('fetchChannel', [remote, id], null),
                reply(
                    'Could not find a ' +
                        other +
                        ' guild or channel with ID `99`.'
                ),
            ];
            await run(id, [call('fetchGuild', [id], null), ...miss]);
            await run(id, [
                call('fetchGuild', [id], { name: 'Hidden' }),
                call('canPreviewGuild', [p, sides(p).local, id]),
                lookup(other, id, {
                    discordGuildId: p === 'Discord' ? '98' : id,
                    fluxerGuildId: p === 'Discord' ? id : '97',
                }),
                ...miss,
            ]);
            await run('confirm', [
                reply('No pending link action. Run `!b link <id>` first.'),
            ]);
        }
    );
    it(
        p + ' link hides guild names on foreign or unavailable ownership',
        async (t) => {
            const run = driver(t, p, 'Link');
            for (const result of [
                { id: 'foreign', discordGuildId: '90', fluxerGuildId: '91' },
                new Error('offline'),
            ]) {
                await run(remote, [
                    guildReads[0],
                    check,
                    lookup(other, remote, result),
                    ...current(p, null),
                    reply(
                        'Could not find a ' +
                            other +
                            ' guild or channel with ID `' +
                            remote +
                            '`. (Link a ' +
                            other +
                            ' guild first with `!b link <' +
                            lower +
                            '-guild-id>`)'
                    ),
                ]);
                await run('confirm', [
                    reply('No pending link action. Run `!b link <id>` first.'),
                ]);
            }
        }
    );
    it(
        p + ' link refuses a replaced guild before webhook creation',
        async (t) => {
            const run = driver(t, p, 'Link');
            await run(there, [
                ...channelReads,
                ...permission(),
                channelPrompt('news'),
            ]);
            await run('confirm', [
                ...permission(),
                ...current(p, { id: 'new' }),
                reply('Failed to link channel: Guild not linked'),
                log('Link channel failed:', 'Guild not linked'),
            ]);
        }
    );
    it(
        p + ' evicts the oldest at capacity and keeps the newest 64',
        async (t) => {
            const { requests, request, accept } = flow(t);
            const first = await request();
            const codes = Array.from({ length: 128 }, (_, i) => {
                const id = String(100 + i);
                const code = requests.request(p, id, id);
                assert.ok(code);
                return { id, code };
            });
            await accept('accept ' + first, [...permission(true), invalid]);
            for (const [i, { id, code }] of codes.entries()) {
                assert.equal(
                    requests.take(other, id, code),
                    i < 64 ? null : id
                );
            }
        }
    );
    it(p + ' replaces only the oldest of three requests for one target', () => {
        const requests = new GuildRequests(() => 0);
        const ids = ['1', '2', '3', '2', '4'];
        const codes = ids.map((id) => {
            const code = requests.request(p, id, remote);
            assert.ok(code);
            return code;
        });
        assert.deepEqual(
            codes.map((code) => requests.take(other, remote, code)),
            [null, null, '3', '2', '4']
        );
    });
    it(p + ' keeps target limits separate across platforms', () => {
        const requests = new GuildRequests(() => 0);
        const first = requests.request(other, '7', remote);
        assert.ok(first);
        for (let i = 1; i <= 3; i++)
            assert.ok(requests.request(p, String(i), remote));
        assert.equal(requests.take(p, remote, first), '7');
    });
    it(p + ' link usage before permission', async (t) => {
        await driver(t, p, 'Link')('', [usage(other)]);
    });
    it(p + ' link raw IDs, mentions and swallowed lookup errors', async (t) => {
        const run = driver(t, p, 'Link');
        for (const id of ['bad', '<#42>', 'all']) {
            const miss =
                'Could not find a ' +
                other +
                ' guild or channel with ID `' +
                id +
                '`.';
            const hint =
                ' (Link a ' +
                other +
                ' guild first with `!b link <' +
                lower +
                '-guild-id>`)';
            const guild = call('fetchGuild', [id], null);
            const channel = call('fetchChannel', [remote, id], null);
            await run(id, [guild, ...current(p, null), reply(miss + hint)]);
            await run(id, [
                fail(guild),
                ...current(p, new Error('offline')),
                reply(miss + hint),
            ]);
            await run(id, [guild, ...current(p), channel, reply(miss)]);
            await run(id, [guild, ...current(p), fail(channel), reply(miss)]);
        }
    });
    it(
        p +
            ' link can still confirm an unnamed channel after failed guild lookup',
        async (t) => {
            const run = driver(t, p, 'Link');
            await run(remote, [
                ...guildReads,
                ...permission(true),
                guildPrompt,
            ]);
            t.mock.timers.tick(1000);
            await run(there, [
                fail(channelReads[0]),
                ...current(p),
                call('fetchChannel', [remote, there], {}),
                ...permission(),
                reply(
                    'Found ' +
                        other +
                        ' channel **#' +
                        there +
                        '**.\nRun `!b link confirm` to link ' +
                        destination +
                        ' to it.',
                    warning,
                    '2025-01-02T15:04:06.000Z'
                ),
            ]);
            t.mock.timers.tick(299000);
            t.mock.timers.setTime(Date.parse(timestamp));
            await run('confirm', [
                ...permission(),
                ...channelWrites,
                reply(
                    p === 'Discord'
                        ? 'Linked <#31> ↔ **#42** successfully.'
                        : 'Linked this channel ↔ **#31** on Discord successfully.',
                    success
                ),
            ]);
        }
    );
    it(
        p +
            ' link channel rejects confirmation elsewhere without consuming the preview',
        async (t) => {
            const run = driver(t, p, 'Link');
            await run(there, [
                ...channelReads,
                ...permission(),
                channelPrompt('news'),
            ]);
            await run(
                'confirm',
                [reply('No pending link action. Run `!b link <id>` first.')],
                { guildId: '99', channelId: '98' }
            );
            await run('confirm', [
                ...permission(),
                ...channelWrites,
                channelDone,
            ]);
        }
    );
    it(
        p + ' link logs rollback failures and preserves the write error',
        async (t) => {
            const run = driver(t, p, 'Link');
            await run(there, [
                ...channelReads,
                ...permission(),
                channelPrompt('news'),
            ]);
            await run('confirm', [
                ...permission(),
                ...failureAt(channelWrites, 10).steps,
                fail(
                    rollback[0],
                    'gone https://example.org/api/webhooks/D31/d31 d31'
                ),
                call('error', [
                    'Failed to delete Discord webhook during link rollback:',
                    {
                        webhookId: 'D31',
                        channelId: '31',
                        error: 'gone [redacted] [redacted]',
                    },
                ]),
                fail(
                    rollback[1],
                    'gone https://example.org/api/webhooks/F42/f42 f42'
                ),
                call('error', [
                    'Failed to delete Fluxer webhook during link rollback:',
                    {
                        webhookId: 'F42',
                        channelId: '42',
                        error: 'gone [redacted] [redacted]',
                    },
                ]),
                reply('Failed to link channel: offline'),
                log('Link channel failed:'),
            ]);
        }
    );
    it(p + ' link unnamed remote guild', async (t) => {
        const name = p === 'Discord' ? remote : 'undefined';
        await driver(
            t,
            p,
            'Link'
        )(remote, [
            call('fetchGuild', [remote], {}),
            check,
            lookup(other, remote, null),
            ...permission(true),
            reply(
                'Found ' +
                    other +
                    ' guild **' +
                    name +
                    '**.\nSomeone with Manage Guild in that server must run `!b link accept CODE` there within 10 minutes.',
                warning
            ),
        ]);
    });
    it(
        p + ' link malformed resolved channel fails at webhook naming',
        async (t) => {
            const run = driver(t, p, 'Link');
            await run('bad', [
                call('fetchGuild', ['bad'], null),
                ...current(p),
                call('fetchChannel', [remote, 'bad'], { name: 'news' }),
                ...permission(),
                channelPrompt('news'),
            ]);
            await run('confirm', [
                ...permission(),
                ...current(p),
                ...writes(
                    p === 'Discord' ? '31' : 'bad',
                    p === 'Discord' ? 'bad' : '42'
                ).slice(0, 3),
                ...(p === 'Discord' ? [channelWrites[5], rollback[0]] : []),
                reply('Failed to link channel: Invalid webhook channel'),
                log('Link channel failed:', 'Invalid webhook channel'),
            ]);
        }
    );
}

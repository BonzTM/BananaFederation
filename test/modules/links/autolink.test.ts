import { it } from 'node:test';
import {
    platforms,
    warning,
    timestamp,
    footer,
    denied,
    type Platform,
} from '../../support/reportCommand';
import {
    call,
    current,
    driver,
    fail,
    failureAt,
    list,
    log,
    memberFailures,
    pair,
    permission,
    fetchRemote,
    reply,
    sides,
    success,
    writes,
} from '../../support/linkCommand';

type Channel = [string, string, boolean?];
function scan(p: Platform, d: Channel[], f: Channel[]) {
    const discord = call(
        'discordChannels',
        [],
        new Map(
            d.map(([id, name, skip]) => [id, { id, name, type: skip ? 2 : 0 }])
        )
    );
    const fluxer = call(
        'fluxerChannels',
        [],
        f.map(([id, name, skip]) => ({ id, name, isTextBased: () => !skip }))
    );
    const fetch = fetchRemote(sides(p).remote);
    return [
        ...permission(),
        ...current(p),
        ...list(p, [pair('77', '88')]),
        ...(p === 'Discord'
            ? [discord, fetch, fluxer]
            : [fluxer, fetch, discord]),
    ];
}
function wizard(description: string) {
    return call('reply', [
        {
            embeds: [
                {
                    title: 'Auto-link Wizard',
                    description,
                    color: warning,
                    timestamp,
                },
            ],
        },
    ]);
}
const confirm = 'Run `!b autolink confirm` to link all proposals.';
const summary = 'Successfully linked **1** of **1** proposed channel pair.';
const one = reply(summary, success);
const line = '> `#news` ↔ `#news` (100% match)';
const preview = wizard(
    '1 proposal found\n\n' +
        line +
        '\n\nAll unlinked channels were matched.\n' +
        confirm
);

for (const p of platforms) {
    const { other } = sides(p);
    const single = scan(p, [['31', 'news']], [['42', 'news']]);
    const mixed = scan(
        p,
        [
            ['51', 'cats'],
            ['31', 'Book-Club'],
            ['71', 'news'],
            ['77', 'linked'],
            ['91', 'voice', true],
            ['92', 'alone'],
            ['93', 'pizza'],
        ],
        [
            ['42', 'book_club'],
            ['62', 'catz'],
            ['82', 'news'],
            ['88', 'pizza'],
            ['94', 'voice'],
            ['95', 'alone', true],
            ['96', 'linked'],
        ]
    );
    const title = p + ' autolink ';
    for (const scenario of memberFailures(p)) {
        it(title + scenario.label, async (t) =>
            driver(t, p, 'Autolink')(
                'confirm',
                scenario.steps,
                scenario.options
            )
        );
    }
    it(
        title + 'requires Manage Webhooks before any reads, even for owner',
        async (t) => {
            await driver(t, p, 'Autolink')(
                '',
                [...permission(false, false, '1'), reply(denied)],
                { user: '1' }
            );
        }
    );
    it(title + 'missing or unavailable bridge', async (t) => {
        const run = driver(t, p, 'Autolink');
        for (const result of [null, new Error('offline')]) {
            const reason =
                result?.message ??
                'this guild is not linked to a ' + other + ' guild';
            await run('confirm', [
                ...permission(),
                ...current(p, result),
                reply(
                    'Cannot run autolink: ' +
                        reason +
                        '. Use `!b link <' +
                        other.toLowerCase() +
                        '-guild-id>` first.'
                ),
            ]);
        }
    });
    it(title + 'missing remote guild after local scan', async (t) => {
        await driver(
            t,
            p,
            'Autolink'
        )('', [
            ...single.slice(0, -2),
            call('fetchGuild', [sides(p).remote], null),
            reply('Could not fetch the linked ' + other + ' guild.'),
        ]);
    });
    for (const index of [5, 6, 7, 8, 9]) {
        const failure = failureAt(single, index);
        it(title + 'propagates when ' + failure.label, async (t) => {
            await driver(t, p, 'Autolink')('confirm', failure.steps, {
                rejects: 'offline',
            });
        });
    }
    it(title + 'counts only eligible unmatched channels', async (t) => {
        await driver(
            t,
            p,
            'Autolink'
        )('confirm', [
            ...scan(
                p,
                [
                    ['31', 'sky'],
                    ['77', 'news'],
                ],
                [
                    ['42', 'fog'],
                    ['62', 'rain'],
                ]
            ),
            reply(
                'No confident channel name matches found among **1** unlinked Discord and **2** unlinked Fluxer text channels.',
                warning
            ),
        ]);
    });
    it(
        title + 'previews raw arguments and recomputes matches at confirmation',
        async (t) => {
            const run = driver(t, p, 'Autolink');
            await run('all', [...single, preview]);
            await run('', [
                ...mixed,
                wizard(
                    '3 proposals found\n\n> `#Book-Club` ↔ `#book_club` (100% match)\n' +
                        line +
                        '\n> `#cats` ↔ `#catz` (75% match)\n\n4 channels had no confident match.\n' +
                        confirm
                ),
            ]);
            await run('CONFIRM extra', [...single, ...writes(), one], {
                thread: true,
            });
        }
    );
    it(
        title +
            'links in descending score and Discord tie order without preview',
        async (t) => {
            await driver(
                t,
                p,
                'Autolink'
            )('confirm', [
                ...mixed,
                ...writes(),
                ...writes('71', '82'),
                ...writes('51', '62'),
                reply(
                    'Successfully linked **3** of **3** proposed channel pairs.',
                    success
                ),
            ]);
        }
    );
    for (const index of [0, 1, 3, 4, 5]) {
        const failure = failureAt(writes(), index);
        it(
            title + 'continues without cleanup when ' + failure.label,
            async (t) => {
                await driver(
                    t,
                    p,
                    'Autolink'
                )('confirm', [
                    ...mixed,
                    ...failure.steps,
                    log('Autolink failed for #Book-Club ↔ #book_club:'),
                    ...writes('71', '82'),
                    ...writes('51', '62'),
                    reply(
                        'Successfully linked **2** of **3** proposed channel pairs.\n\nFailures:\n> `#Book-Club` ↔ `#book_club`: offline',
                        warning
                    ),
                ]);
            }
        );
    }
    it(
        title + 'reports both duplicate checks around a successful pair',
        async (t) => {
            const last = writes('51', '62');
            await driver(
                t,
                p,
                'Autolink'
            )('confirm', [
                ...mixed,
                ...writes().slice(0, 3),
                { ...writes()[3], result: pair() },
                log(
                    'Autolink failed for #Book-Club ↔ #book_club:',
                    'Discord channel already linked'
                ),
                ...writes('71', '82'),
                ...last.slice(0, 4),
                { ...last[4], result: pair('51', '62') },
                log(
                    'Autolink failed for #cats ↔ #catz:',
                    'Fluxer channel already linked'
                ),
                reply(
                    'Successfully linked **1** of **3** proposed channel pairs.\n\nFailures:\n> `#Book-Club` ↔ `#book_club`: Discord channel already linked\n> `#cats` ↔ `#catz`: Fluxer channel already linked',
                    warning
                ),
            ]);
        }
    );
    it(title + 'propagates summary failure after writes', async (t) => {
        await driver(t, p, 'Autolink')(
            'confirm',
            [...single, ...writes(), fail(one)],
            { rejects: 'offline' }
        );
    });
}

// 92-character names fit 19 complete lines per description in both formats.
const names = Array.from({ length: 21 }, (_, i) =>
    String(100 + i).padEnd(92, 'x')
);
const channels = (base: number): Channel[] =>
    names.map((name, i) => [String(base + i), name]);
for (const p of platforms) {
    const reads = scan(p, channels(100), channels(200));
    it(
        p + ' autolink chunks the wizard and timestamps only the last embed',
        async (t) => {
            const lines = names.map(
                (name) => '> `#' + name + '` ↔ `#' + name + '` (100% match)'
            );
            await driver(
                t,
                p,
                'Autolink'
            )('', [
                ...reads,
                call('reply', [
                    {
                        embeds: [
                            {
                                title: 'Auto-link Wizard',
                                color: warning,
                                description:
                                    '21 proposals found\n\n' +
                                    lines.slice(0, 19).join('\n'),
                            },
                            {
                                color: warning,
                                description:
                                    lines.slice(19).join('\n') +
                                    '\n\nAll unlinked channels were matched.\n' +
                                    confirm,
                                timestamp,
                            },
                        ],
                    },
                ]),
            ]);
        }
    );
    it(p + ' autolink chunks all failures in order', async (t) => {
        const lines = names.map(
            (name) => '> `#' + name + '` ↔ `#' + name + '`: offline'
        );
        const failures = names.flatMap((name, i) => [
            fail(writes(String(100 + i), String(200 + i))[0]),
            log('Autolink failed for #' + name + ' ↔ #' + name + ':'),
        ]);
        await driver(
            t,
            p,
            'Autolink'
        )('confirm', [
            ...reads,
            ...failures,
            call('reply', [
                {
                    embeds: [
                        {
                            color: warning,
                            description:
                                'Successfully linked **0** of **21** proposed channel pairs.\n\nFailures:\n' +
                                lines.slice(0, 19).join('\n'),
                        },
                        {
                            color: warning,
                            description: lines.slice(19).join('\n'),
                            timestamp,
                        },
                    ],
                },
            ]),
        ]);
    });
}

for (const p of platforms) {
    it(
        p + ' autolink includes invocation footer and singular unmatched count',
        async (t) => {
            const reads = scan(
                p,
                [
                    ['31', 'news'],
                    ['33', 'sky'],
                ],
                [['42', 'news']]
            );
            if (p === 'Fluxer') {
                reads.splice(7, 0, call('resolveGuild'));
                reads.unshift(call('resolveGuild'));
            }
            await driver(
                t,
                p,
                'Autolink',
                true
            )(
                '',
                [
                    ...reads,
                    call('reply', [
                        {
                            embeds: [
                                {
                                    title: 'Auto-link Wizard',
                                    description:
                                        '1 proposal found\n\n' +
                                        line +
                                        '\n\n1 channel had no confident match.\n' +
                                        confirm,
                                    color: warning,
                                    footer: footer(p, 'autolink'),
                                    timestamp,
                                },
                            ],
                        },
                    ]),
                ],
                { uncached: p === 'Fluxer' }
            );
        }
    );
}

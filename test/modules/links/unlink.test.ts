import { it } from 'node:test';
import { platforms, warning } from '../../support/reportCommand';
import {
    call,
    confirmationTests,
    current,
    driver,
    fail,
    failureAt,
    list,
    log,
    lookup,
    pair,
    permission,
    reply,
    sides,
    success,
} from '../../support/linkCommand';

const first = { ...pair(), id: 'row', linkId: 'short' };
const second = { ...pair('51', '62'), id: 'row2', linkId: 'short2' };
function removeHooks(row: typeof first) {
    return [
        call('deleteDiscordWebhook', [
            row.discordWebhookId,
            row.discordWebhookToken,
        ]),
        call('deleteFluxerWebhook', [
            row.fluxerWebhookId,
            row.fluxerWebhookToken,
        ]),
    ];
}
const guildDone = reply(
    'Server bridge removed. All channel links have been deleted.',
    success
);
const channelDone = reply('Channel bridge removed.', success);

for (const p of platforms) {
    const { other, remote, local, here, there } = sides(p);
    const guildReads = current(p);
    const guildPrompt = reply(
        'This will remove the bridge between this ' +
            p +
            ' server and ' +
            other +
            ' guild `' +
            remote +
            '`, including **all** channel links.\nRun `!b unlink confirm` to proceed.',
        warning
    );
    const channelReads = [...current(p), ...list(p, [first])];
    const channelPrompt = reply(
        'This will remove the channel bridge for ' +
            other +
            ' channel `' +
            there +
            '` ↔ <#' +
            here +
            '>.\nRun `!b unlink confirm` to proceed.',
        warning
    );
    const enumerate = [
        call('removeGuildLinkFrom' + p, [local, 'G']),
        lookup(p, local),
        call('begin'),
        call('channel.findAllByGuild', ['G', 'tx'], [first, second]),
    ];
    const cleanup = [...removeHooks(first), ...removeHooks(second)];
    const removeGuild = [
        call('message.deleteByGuildLinkId', ['G', 'tx']),
        call('channel.deleteByGuildLinkId', ['G', 'tx']),
        call('guild.deleteById', ['G', 'tx']),
        call('commit'),
    ];
    const guildOps = [...enumerate, ...removeGuild, ...cleanup];
    const channelOps = [
        call('removeChannelLinkFor' + p, [local, 'short', 'row']),
        lookup(p, local),
        call('channel.findByGuildAndLinkId', ['G', 'short'], first),
        call('channel.deleteById', ['row']),
        ...removeHooks(first),
    ];
    confirmationTests(
        p,
        'Unlink',
        true,
        guildReads,
        guildPrompt,
        guildOps,
        guildDone,
        [
            failureAt(guildOps, 1),
            ...[4, 5, 6].map((i) => {
                const failure = failureAt(guildOps, i);
                failure.steps.push(call('rollback'));
                return failure;
            }),
            {
                label: 'guild vanished before removal',
                steps: [enumerate[0], lookup(p, local, null)],
                message: 'Guild not linked',
            },
        ]
    );
    confirmationTests(
        p,
        'Unlink',
        false,
        channelReads,
        channelPrompt,
        channelOps,
        channelDone,
        [
            ...[1, 2, 3].map((i) => failureAt(channelOps, i)),
            {
                label: 'guild missing before deleting hooks',
                steps: [...channelOps.slice(0, 1), lookup(p, local, null)],
                message: 'Guild not linked',
            },
            {
                label: 'missing channel leaves hooks intact',
                steps: [
                    ...channelOps.slice(0, 2),
                    call('channel.findByGuildAndLinkId', ['G', 'short'], null),
                ],
                message: 'Link not found',
            },
        ]
    );

    for (const guild of [true, false]) {
        const kind = guild ? 'guild' : 'channel';
        const hooks = guild ? cleanup : removeHooks(first);
        for (const [index, hook] of hooks.entries()) {
            it(
                p +
                    ' unlink ' +
                    kind +
                    ' logs missing ' +
                    hook.args[0] +
                    ' at ' +
                    index +
                    ' and continues',
                async (t) => {
                    const run = driver(t, p, 'Unlink');
                    await run(guild ? remote : there, [
                        ...(guild ? guildReads : channelReads),
                        ...permission(guild),
                        guild ? guildPrompt : channelPrompt,
                    ]);
                    const side = index % 2 ? 'Fluxer' : 'Discord';
                    await run('confirm', [
                        ...permission(guild),
                        ...(guild
                            ? [...enumerate, ...removeGuild]
                            : channelOps.slice(0, 4)),
                        ...hooks.slice(0, index),
                        fail(
                            hook,
                            'gone https://example.org/webhooks/' +
                                hook.args[1] +
                                '/' +
                                hook.args[2] +
                                ' ' +
                                hook.args[2]
                        ),
                        call('error', [
                            'Failed to delete ' +
                                side +
                                ' webhook during ' +
                                kind +
                                ' unlink:',
                            {
                                webhookId: hook.args[1],
                                channelId: String(hook.args[1]).slice(1),
                                error: 'gone [redacted] [redacted]',
                            },
                        ]),
                        ...hooks.slice(index + 1),
                        guild ? guildDone : channelDone,
                    ]);
                }
            );
        }
    }
    it(
        p +
            ' unlink deletes database rows without webhook calls on empty guild',
        async (t) => {
            const run = driver(t, p, 'Unlink');
            await run(remote, [
                ...guildReads,
                ...permission(true),
                guildPrompt,
            ]);
            await run('confirm', [
                ...permission(true),
                ...enumerate.slice(0, 3),
                { ...enumerate[3], result: [] },
                ...removeGuild,
                guildDone,
            ]);
        }
    );
    for (const [label, steps] of [
        [
            'failed enumeration',
            [...enumerate.slice(0, 3), fail(enumerate[3]), call('rollback')],
        ],
        ['failed guild read', [enumerate[0], fail(enumerate[1])]],
        ['failed commit', [...guildOps.slice(0, 7), fail(removeGuild[3])]],
    ] as const) {
        it(p + ' unlink stops on ' + label, async (t) => {
            const run = driver(t, p, 'Unlink');
            await run(remote, [
                ...guildReads,
                ...permission(true),
                guildPrompt,
            ]);
            await run('confirm', [
                ...permission(true),
                ...steps,
                reply('Failed to unlink guild: offline'),
                log('Unlink guild failed:'),
            ]);
        });
    }
    const none = reply('No pending unlink action. Run `!b unlink <id>` first.');
    const missing = (id: string) =>
        reply(
            'No active link found for ID `' +
                id +
                '`.\nUse `!b list` to see active links.'
        );
    for (const guild of [true, false]) {
        const kind = guild ? 'guild' : 'channel';
        const id = guild ? remote : there;
        const start = [
            ...(guild ? guildReads : channelReads),
            ...permission(guild),
            guild ? guildPrompt : channelPrompt,
        ];
        it(
            p +
                ' unlink ' +
                kind +
                ' rejects confirmation elsewhere without consuming the preview',
            async (t) => {
                const run = driver(t, p, 'Unlink');
                await run(id, start);
                await run('confirm', [none], { guildId: '99' });
                await run('confirm', [
                    ...permission(guild),
                    ...(guild ? guildOps : channelOps),
                    guild ? guildDone : channelDone,
                ]);
            }
        );
        it(p + ' unlink ' + kind + ' refuses a replacement row', async (t) => {
            const run = driver(t, p, 'Unlink');
            await run(id, start);
            const message = guild ? 'Guild not linked' : 'Link not found';
            await run('confirm', [
                ...permission(guild),
                ...(guild
                    ? [enumerate[0], lookup(p, local, { id: 'replacement' })]
                    : [
                          ...channelOps.slice(0, 2),
                          {
                              ...channelOps[2],
                              result: { ...first, id: 'replacement' },
                          },
                      ]),
                reply('Failed to unlink ' + kind + ': ' + message),
                log('Unlink ' + kind + ' failed:', message),
            ]);
        });
    }
    it(p + ' unlink refuses unrelated remote guild', async (t) => {
        const run = driver(t, p, 'Unlink');
        await run('123', [...current(p), ...list(p, [first]), missing('123')]);
        await run('confirm', [none]);
    });
    it(
        p + ' unlink hides foreign channels even in a mixed result',
        async (t) => {
            const run = driver(t, p, 'Unlink');
            await run(there, [
                ...current(p),
                ...list(p, [{ ...first, guildLinkId: 'foreign' }]),
                missing(there),
            ]);
            await run('confirm', [none]);
        }
    );
    it(
        p + ' unlink from unbridged server cannot delete victim hooks',
        async (t) => {
            const run = driver(t, p, 'Unlink');
            const attacker = { guildId: '99' };
            await run(
                there,
                [
                    call('getGuildLinkFor' + p + 'Guild', ['99']),
                    lookup(p, '99', null),
                    missing(there),
                ],
                attacker
            );
            await run('confirm', [none], attacker);
            await run(there, [...channelReads, ...permission(), channelPrompt]);
        }
    );
    it(p + ' unlink usage and raw unknown IDs before permission', async (t) => {
        const run = driver(t, p, 'Unlink');
        await run('', [
            reply(
                'Usage: `!b unlink <id>`\n> Provide the ' +
                    other +
                    ' guild ID to unbridge servers, or a ' +
                    other +
                    ' channel ID to remove a channel link.\n> Then run `!b unlink confirm` to proceed.\n> Use `!b list` to see active links and their IDs.'
            ),
        ]);
        for (const id of ['all', '<#31>', '123']) {
            await run(id, [...current(p), ...list(p, []), missing(id)]);
            await run(id, [...current(p, new Error('offline')), missing(id)]);
            await run(id, [
                ...current(p),
                ...list(p, new Error('offline')),
                missing(id),
            ]);
        }
    });
}

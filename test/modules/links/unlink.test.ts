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
    const guildReads = current(other);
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
    const channelReads = [
        call('getGuildLinkFor' + other + 'Guild', [there]),
        lookup(other, there, null),
        call('getChannelLinkBy' + other + 'ChannelId', [there]),
        call('channel.findBy' + other + 'ChannelId', [there], first),
    ];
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
    const enumerate = list(p, [first, second]);
    const cleanup = [...removeHooks(first), ...removeHooks(second)];
    const removeGuild = [
        call('removeGuildLinkFrom' + p, [local]),
        lookup(p, local),
        call('message.deleteByGuildLinkId', ['G']),
        call('channel.deleteByGuildLinkId', ['G']),
        call('guild.deleteById', ['G']),
    ];
    const guildOps = [...enumerate, ...cleanup, ...removeGuild];
    const channelOps = [
        ...removeHooks(first),
        call('removeChannelLinkFor' + p, [local, 'short']),
        lookup(p, local),
        call('channel.findByGuildAndLinkId', ['G', 'short'], first),
        call('channel.deleteById', ['row']),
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
            ...[8, 9, 10, 11].map((i) => failureAt(guildOps, i)),
            {
                label: 'guild vanished after webhook cleanup',
                steps: [
                    ...enumerate,
                    ...cleanup,
                    removeGuild[0],
                    lookup(p, local, null),
                ],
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
            ...[3, 4, 5].map((i) => failureAt(channelOps, i)),
            {
                label: 'guild missing after deleting hooks',
                steps: [...channelOps.slice(0, 3), lookup(p, local, null)],
                message: 'Guild not linked',
            },
            {
                label: 'foreign channel hooks deleted before checking membership',
                steps: [
                    ...channelOps.slice(0, 4),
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
                        ...(guild ? enumerate : []),
                        ...hooks.slice(0, index),
                        fail(hook, 'gone'),
                        log(
                            'Failed to delete ' +
                                side +
                                ' webhook during ' +
                                kind +
                                ' unlink:',
                            'gone'
                        ),
                        ...hooks.slice(index + 1),
                        ...(guild
                            ? [...removeGuild, guildDone]
                            : [...channelOps.slice(2), channelDone]),
                    ]);
                }
            );
        }
    }
    for (const [label, reads] of [
        ['empty guild', list(p, [])],
        ['failed enumeration', list(p, new Error('offline'))],
        ['failed guild read', [enumerate[0], fail(enumerate[1])]],
    ] as const) {
        it(
            p +
                ' unlink deletes database rows without webhook calls on ' +
                label,
            async (t) => {
                const run = driver(t, p, 'Unlink');
                await run(remote, [
                    ...guildReads,
                    ...permission(true),
                    guildPrompt,
                ]);
                await run('confirm', [
                    ...permission(true),
                    ...reads,
                    ...removeGuild,
                    guildDone,
                ]);
            }
        );
    }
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
            const reads = channelReads.map((step) => ({
                ...step,
                args: [step.args[0], id],
                result: null,
            }));
            const miss = reply(
                'No active link found for ID `' +
                    id +
                    '`.\nUse `!b list` to see active links.'
            );
            await run(id, [...reads, miss]);
            await run(id, [
                reads[0],
                fail(reads[1]),
                reads[2],
                fail(reads[3]),
                miss,
            ]);
        }
    });
}

for (const p of platforms) {
    it(
        p +
            ' unlink accepts an unrelated remote guild and removes the confirming guild',
        async (t) => {
            const run = driver(t, p, 'Unlink');
            const { other } = sides(p);
            await run('123', [
                call('getGuildLinkFor' + other + 'Guild', ['123']),
                lookup(other, '123', { id: 'foreign' }),
                ...permission(true),
                reply(
                    'This will remove the bridge between this ' +
                        p +
                        ' server and ' +
                        other +
                        ' guild `123`, including **all** channel links.\nRun `!b unlink confirm` to proceed.',
                    warning
                ),
            ]);
            const confirming = { id: 'confirming' };
            await run(
                'confirm',
                [
                    ...permission(true),
                    call('getChannelLinksFor' + p + 'Guild', ['99']),
                    lookup(p, '99', confirming),
                    call('channel.findAllByGuild', ['confirming'], []),
                    call('removeGuildLinkFrom' + p, ['99']),
                    lookup(p, '99', confirming),
                    call('message.deleteByGuildLinkId', ['confirming']),
                    call('channel.deleteByGuildLinkId', ['confirming']),
                    call('guild.deleteById', ['confirming']),
                    guildDone,
                ],
                { guildId: '99' }
            );
        }
    );
}

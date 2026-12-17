import { it } from 'node:test';
import { platforms, warning, timestamp } from '../../support/reportCommand';
import {
    call,
    confirmationTests,
    current,
    driver,
    fail,
    failureAt,
    log,
    lookup,
    permission,
    reply,
    sides,
    success,
    writes,
} from '../../support/linkCommand';

for (const p of platforms) {
    const { other, remote, there, here } = sides(p);
    const lower = other.toLowerCase();
    const guildReads = [call('fetchGuild', [remote], { name: 'North' })];
    const guildPrompt = reply(
        'Found ' +
            other +
            ' guild **North**.\nRun `!b link confirm` to bridge this ' +
            p +
            ' server to it.',
        warning
    );
    const guildWrites = [
        call('createGuildLink', ['11', '22']),
        lookup('Discord', '11', null),
        lookup('Fluxer', '22', null),
        call('guild.create', ['11', '22']),
    ];
    const guildDone = reply(
        'This ' +
            p +
            ' server is now bridged with ' +
            other +
            ' guild **North**.\nUse `!b link <' +
            lower +
            '-channel-id>` in any channel to start linking channels.',
        success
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
    const channelWrites = writes();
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
    confirmationTests(
        p,
        'Link',
        true,
        guildReads,
        guildPrompt,
        guildWrites,
        guildDone,
        [
            ...[1, 2, 3].map((i) => failureAt(guildWrites, i)),
            duplicate(true, 'Discord', 1),
            duplicate(true, 'Fluxer', 2),
        ]
    );
    confirmationTests(
        p,
        'Link',
        false,
        channelReads,
        channelPrompt('news'),
        channelWrites,
        channelDone,
        [
            ...[0, 1, 3, 4, 5].map((i) => failureAt(channelWrites, i)),
            duplicate(false, 'Discord', 3),
            duplicate(false, 'Fluxer', 4),
        ]
    );

    it(p + ' link usage before permission', async (t) => {
        await driver(
            t,
            p,
            'Link'
        )('', [
            reply(
                'Usage: `!b link <id>`\n> Provide a ' +
                    other +
                    ' guild ID to bridge servers, or a ' +
                    other +
                    ' channel ID to bridge channels.\n> Then run `!b link confirm` to proceed.'
            ),
        ]);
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
            ' link replaces pending guild with unnamed channel after failed guild lookup',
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
    it(p + ' link uses confirming guild and original remote ID', async (t) => {
        const run = driver(t, p, 'Link');
        await run(remote, [...guildReads, ...permission(true), guildPrompt]);
        const [d, f] = p === 'Discord' ? ['99', '22'] : ['11', '99'];
        await run(
            'confirm',
            [
                ...permission(true),
                call('createGuildLink', [d, f]),
                lookup('Discord', d, null),
                lookup('Fluxer', f, null),
                call('guild.create', [d, f]),
                guildDone,
            ],
            { guildId: '99' }
        );
    });
    it(
        p + ' link uses the original pair even when confirmed in another guild',
        async (t) => {
            const run = driver(t, p, 'Link');
            await run(there, [
                ...channelReads,
                ...permission(),
                channelPrompt('news'),
            ]);
            await run(
                'confirm',
                [...permission(), ...channelWrites, channelDone],
                { guildId: '99', channelId: '98' }
            );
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
            ...permission(true),
            reply(
                'Found ' +
                    other +
                    ' guild **' +
                    name +
                    '**.\nRun `!b link confirm` to bridge this ' +
                    p +
                    ' server to it.',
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
                ...(p === 'Discord' ? [channelWrites[0]] : []),
                reply('Failed to link channel: Invalid webhook channel'),
                log('Link channel failed:', 'Invalid webhook channel'),
            ]);
        }
    );
}

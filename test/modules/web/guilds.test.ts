import {
    guildId,
    foreignGuild,
    unknownId,
    check,
    deletes,
} from '../../support/dashboard';

const list = 'GET /api/guilds';
const empty = {
    linkedPairs: [],
    unlinkedDiscordGuilds: [],
    unlinkedFluxerGuilds: [],
};
for (const user of ['guest', 'neither', 'hooksOnly'] as const)
    check(list, { user }, 200, empty);
for (const user of [
    'discord',
    'fluxer',
    'both',
    'onlyD',
    'onlyF',
    'guildOnly',
] as const) {
    const discord = {
        id: '11',
        name: user === 'fluxer' || user === 'onlyF' ? 'liveD' : 'member11',
        icon: null,
        botPresent: true,
    };
    const fluxer = {
        id: '22',
        name: user === 'discord' || user === 'onlyD' ? 'liveF' : 'member22',
        icon: null,
        botPresent: true,
    };
    check(
        list,
        { user },
        200,
        { ...empty, linkedPairs: [{ guildLinkId: guildId, discord, fluxer }] },
        [['all']]
    );
}
check(list, { fail: 'all' }, 500, { error: 'Failed to list guilds' }, [
    ['all'],
]);

const create = 'POST /api/guild-links';
const body = { discordGuildId: '11', fluxerGuildId: '22' };
const deniedD = { error: 'You do not manage that Discord guild' };
const deniedF = { error: 'You do not manage that Fluxer guild' };
for (const user of ['guest', 'discord', 'fluxer'] as const)
    check(create, { user, body }, 401, {
        error: 'Must be logged in with both Discord and Fluxer',
    });
for (const user of ['neither', 'onlyF', 'hooksOnly'] as const)
    check(create, { user, body }, 403, deniedD);
check(create, { user: 'onlyD', body }, 403, deniedF);
for (const discordGuildId of [11, '99', '77'])
    check(create, { body: { ...body, discordGuildId } }, 403, deniedD);
for (const fluxerGuildId of [['22'], '99', '88'])
    check(create, { body: { ...body, fluxerGuildId } }, 403, deniedF);
for (const partial of [{}, { discordGuildId: '11' }, { fluxerGuildId: '22' }])
    check(create, { body: partial }, 400, {
        error: 'discordGuildId and fluxerGuildId are required',
    });
for (const invalid of [undefined, null, [], 42, false, 'bad'])
    check(create, { body: invalid }, 400, {
        error: 'discordGuildId and fluxerGuildId are required',
    });
const insert = [['createGuild', '11', '22']];
check(create, { body }, 201, { guildLinkId: 'new' }, insert);
check(create, { body, user: 'guildOnly' }, 201, { guildLinkId: 'new' }, insert);
check(
    create,
    { body, fail: 'createGuild' },
    500,
    { error: 'Failed to create guild link' },
    insert
);

const remove = 'DELETE /api/guild-links/';
const denial = { error: 'You do not manage either linked guild' };
const lookup = [['guild', guildId]];
const reads = [...lookup, ['list', guildId]];
const drop = [['dropMessages'], ['dropChannels'], ['removeGuild', guildId]];
const failure = { error: 'Failed to remove guild link' };
const writes = [...reads, ...drop, ['commit'], ...deletes];
for (const user of ['guest', 'neither', 'hooksOnly'] as const)
    check(remove + guildId, { user }, 403, denial, lookup);
for (const user of [
    'discord',
    'fluxer',
    'both',
    'onlyD',
    'onlyF',
    'guildOnly',
] as const)
    check(remove + guildId, { user }, 204, '', writes);
check(remove + foreignGuild, {}, 403, denial, [['guild', foreignGuild]]);
for (const id of ['!', unknownId])
    check(remove + id, {}, 403, denial, [['guild', id]]);
check(remove + guildId, { fail: 'list' }, 500, failure, reads);
for (const fail of ['deleteD', 'deleteF'])
    check(remove + guildId, { fail, extra: true }, 204, '', [
        ...writes,
        ['deleteD', 'd3', 'fixture-d'],
        ['deleteF', 'f3', 'fixture-f'],
    ]);
check(remove + guildId, { fail: 'removeGuild' }, 500, failure, [
    ...reads,
    ...drop,
]);
check(remove + '!', { fail: 'guild' }, 500, failure, [['guild', '!']]);
check(remove + unknownId, { user: 'guest' }, 403, denial, [
    ['guild', unknownId],
]);
check(remove + guildId, { replaced: 'guild' }, 500, failure, lookup);
check(
    create,
    { body, fail: 'createGuild', conflict: true },
    409,
    { error: 'Discord guild already linked' },
    insert
);
check(remove + unknownId, { user: 'neither' }, 403, denial, [
    ['guild', unknownId],
]);

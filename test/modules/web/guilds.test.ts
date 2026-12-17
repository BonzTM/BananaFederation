import {
    guildId,
    foreignGuild,
    unknownId,
    check,
    deletes,
    internal,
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
check(list, { fail: 'all' }, 500, internal, [['all']]);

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
check(create, {}, 500, internal);
const insert = [['createGuild', '11', '22']];
check(create, { body }, 201, { guildLinkId: 'new' }, insert);
check(create, { body, user: 'guildOnly' }, 201, { guildLinkId: 'new' }, insert);
check(create, { body, fail: 'createGuild' }, 409, { error: 'offline' }, insert);

const remove = 'DELETE /api/guild-links/';
const denial = { error: 'You do not manage either linked guild' };
const lookup = [['guild', guildId]];
const reads = [...lookup, ['list', '11']];
const drop = ['removeGuild', '11'];
const writes = [...reads, ...deletes, drop];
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
    check(remove + id, {}, 404, { error: 'Guild link not found' }, [
        ['guild', id],
    ]);
check(remove + guildId, { fail: 'list' }, 204, '', [...reads, drop]);
for (const fail of ['deleteD', 'deleteF'])
    check(remove + guildId, { fail, extra: true }, 204, '', [
        ...reads,
        ...deletes,
        ['deleteD', 'd3', 'fixture-d'],
        ['deleteF', 'f3', 'fixture-f'],
        drop,
    ]);
check(
    remove + guildId,
    { fail: 'removeGuild' },
    500,
    { error: 'offline' },
    writes
);
check(remove + '!', { fail: 'guild' }, 500, internal, [['guild', '!']]);
check(
    remove + unknownId,
    { user: 'guest' },
    404,
    { error: 'Guild link not found' },
    [['guild', unknownId]]
);

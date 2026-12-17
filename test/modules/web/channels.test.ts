import {
    guildId,
    foreignGuild,
    channelId,
    foreignChannel,
    unknownId,
    orphanId,
    check,
    deletes,
} from '../../support/dashboard';

const guild = [['guild', guildId]];
const reads = [...guild, ['list', '11'], ['fetch', '22']];
const denied = {
    error: 'You do not have Manage Webhooks on either linked guild',
};
const errors = [
    'Failed to list channels',
    'Failed to preview automatic links',
    'Failed to link channels',
];
const createError = { error: 'Failed to create channel link' };
const removeError = { error: 'Failed to remove channel link' };
const create = 'POST /api/channel-links';
const body = {
    guildLinkId: guildId,
    discordChannelId: '33',
    fluxerChannelId: '44',
};
const remove = 'DELETE /api/channel-links/';
const lookup = [['channel', channelId], ...guild];
const deletion = [...lookup, ['removeChannel', channelId], ...deletes];
const auto = 'POST /api/guild-links/' + guildId + '/autolink';
const summary = {
    categoryId: null,
    categoryName: null,
    position: 1,
    name: 'chat',
};
const discordChannel = { ...summary, id: '33', categoryPosition: null };
const fluxerChannel = { ...summary, id: '44', categoryPosition: -1 };
const match = { discordChannel, fluxerChannel };
const linked = [
    {
        id: channelId,
        discordChannel: { id: '31', name: 'old' },
        fluxerChannel: { id: '42', name: 'old' },
    },
];
const listing = {
    linked,
    unlinkedDiscordChannels: [discordChannel],
    unlinkedFluxerChannels: [fluxerChannel],
};
const preview = {
    proposals: [{ ...match, score: 1 }],
    unmatchedDiscordCount: 0,
    unmatchedFluxerCount: 0,
};
const success = { linkedCount: 1, results: [match] };
function writes(discordChannelId: string, fluxerChannelId: string) {
    return [
        ['available', discordChannelId, fluxerChannelId],
        [
            'createD',
            discordChannelId,
            'BananaFederation · Fluxer bridge for ' + discordChannelId,
        ],
        [
            'createF',
            fluxerChannelId,
            'BananaFederation · Discord bridge for ' + fluxerChannelId,
        ],
        [
            'createChannel',
            {
                guildLinkId: guildId,
                discordChannelId,
                fluxerChannelId,
                discordWebhookId: 'D',
                discordWebhookToken: 'dummyD',
                fluxerWebhookId: 'F',
                fluxerWebhookToken: 'dummyF',
            },
        ],
    ];
}
const insert = writes('33', '44');
const routes = [
    ['GET /api/guild-links/' + guildId + '/channels', listing, reads],
    ['GET /api/guild-links/' + guildId + '/autolink', preview, reads],
    [auto, success, [...reads, ...insert]],
] as const;
for (const user of ['guest', 'neither', 'guildOnly'] as const) {
    for (const [path] of routes) check(path, { user }, 403, denied, guild);
    check(create, { user, body }, 403, denied, guild);
    check(remove + channelId, { user }, 403, denied, lookup);
}
for (const user of [
    'discord',
    'fluxer',
    'both',
    'onlyD',
    'onlyF',
    'hooksOnly',
] as const) {
    for (const [path, response, calls] of routes)
        check(path, { user }, 200, response, [...calls]);
    check(create, { user, body }, 201, { id: 'new' }, [...reads, ...insert]);
    check(remove + channelId, { user }, 204, '', deletion);
}
for (const id of ['!', unknownId, foreignGuild]) {
    const calls = [['guild', id]];
    for (const [path] of routes)
        check(path.replace(guildId, id), {}, 403, denied, calls);
    check(create, { body: { ...body, guildLinkId: id } }, 403, denied, calls);
}
const missingGuild = ['guild', '00000000-0000-0000-0000-000000000000'];
for (const id of ['!', unknownId])
    check(remove + id, {}, 403, denied, [['channel', id], missingGuild]);
check(remove + foreignChannel, {}, 403, denied, [
    ['channel', foreignChannel],
    ['guild', foreignGuild],
]);
check(remove + orphanId, {}, 403, denied, [
    ['channel', orphanId],
    ['guild', 'missing'],
]);
for (const field of Object.keys(body))
    check(create, { body: { ...body, [field]: '' } }, 400, {
        error: 'guildLinkId, discordChannelId and fluxerChannelId are required',
    });
for (const invalid of [undefined, null, [], 42, false, 'bad', {}])
    check(create, { body: invalid }, 400, {
        error: 'guildLinkId, discordChannelId and fluxerChannelId are required',
    });
for (const discordChannelId of [33, '99', '71', '31'])
    check(
        create,
        { body: { ...body, discordChannelId } },
        400,
        { error: 'discordChannelId does not belong to this guild link' },
        reads
    );
for (const fluxerChannelId of [['44'], '99', '82', '42'])
    check(
        create,
        { body: { ...body, fluxerChannelId } },
        400,
        { error: 'fluxerChannelId does not belong to this guild link' },
        reads
    );
for (const [i, [path]] of routes.entries())
    check(path, { fail: 'fetch' }, 500, { error: errors[i] }, reads);
check(create, { body, fail: 'fetch' }, 500, createError, reads);
check(
    routes[0][0],
    { offline: true },
    200,
    {
        ...listing,
        linked: [{ ...linked[0], fluxerChannel: { id: '42', name: '42' } }],
        unlinkedFluxerChannels: [],
    },
    reads.slice(0, 2)
);
const second = {
    discordChannel: { ...discordChannel, id: '35', position: 2, name: 'news' },
    fluxerChannel: { ...fluxerChannel, id: '46', position: 2, name: 'news' },
};
for (const [index, fail] of ['createD', 'createF', 'createChannel'].entries()) {
    const rollback = [
        ['deleteD', 'D', 'dummyD'],
        ['deleteF', 'F', 'dummyF'],
    ];
    const attempted = [
        ...reads,
        ...insert.slice(0, index + 2),
        ...rollback.slice(0, index),
    ];
    check(
        create,
        { body, fail, loggedId: guildId },
        500,
        createError,
        attempted
    );
    const failure = { ...match, ...createError };
    check(
        auto,
        { fail },
        200,
        { linkedCount: 0, results: [failure] },
        attempted
    );
    check(
        auto,
        { fail, extra: true },
        200,
        { linkedCount: 1, results: [failure, second] },
        [...attempted, ...writes('35', '46')]
    );
}
for (const fail of ['deleteD', 'deleteF'])
    check(remove + channelId, { fail }, 204, '', deletion);
check(
    remove + channelId,
    { fail: 'removeChannel', loggedId: channelId },
    500,
    removeError,
    deletion.slice(0, 3)
);

// A repository can reject a malformed UUID instead of returning no row.
for (const [i, [path]] of routes.entries()) {
    check(
        path.replace(guildId, '!'),
        { fail: 'guild' },
        500,
        { error: errors[i] },
        [['guild', '!']]
    );
    check(path.replace(guildId, unknownId), { user: 'guest' }, 403, denied, [
        ['guild', unknownId],
    ]);
}
check(
    create,
    { body: { ...body, guildLinkId: '!' }, fail: 'guild' },
    500,
    createError,
    [['guild', '!']]
);
check(
    create,
    { body: { ...body, guildLinkId: unknownId }, user: 'guest' },
    403,
    denied,
    [['guild', unknownId]]
);
check(remove + '!', { fail: 'channel' }, 500, removeError, [['channel', '!']]);
check(remove + unknownId, { user: 'guest' }, 403, denied, [
    ['channel', unknownId],
    missingGuild,
]);
check(remove + channelId, { fail: 'guild' }, 500, removeError, lookup);
check(
    auto,
    { offline: true },
    200,
    { linkedCount: 0, results: [] },
    reads.slice(0, 2)
);
check(
    routes[1][0],
    { offline: true },
    200,
    { proposals: [], unmatchedDiscordCount: 1, unmatchedFluxerCount: 0 },
    reads.slice(0, 2)
);

check(remove + channelId, { replaced: 'channel' }, 500, removeError, lookup);
const conflict = { error: 'Discord channel already linked' };
check(create, { body, fail: 'available', conflict: true }, 409, conflict, [
    ...reads,
    insert[0],
]);
check(
    auto,
    { fail: 'available', conflict: true },
    200,
    { linkedCount: 0, results: [{ ...match, ...conflict }] },
    [...reads, insert[0]]
);

// A signed-in user without permissions gets the same denial as for the real pair.
for (const [path] of routes)
    check(path.replace(guildId, unknownId), { user: 'neither' }, 403, denied, [
        ['guild', unknownId],
    ]);
check(
    create,
    { user: 'neither', body: { ...body, guildLinkId: unknownId } },
    403,
    denied,
    [['guild', unknownId]]
);
check(remove + unknownId, { user: 'neither' }, 403, denied, [
    ['channel', unknownId],
    missingGuild,
]);

const alias = guildId.replace(/-/g, '');
check(create, { body: { ...body, guildLinkId: alias } }, 201, { id: 'new' }, [
    ['guild', alias],
    ...reads.slice(1),
    ...insert,
]);

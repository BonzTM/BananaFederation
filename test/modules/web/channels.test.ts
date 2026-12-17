import {
    guildId,
    foreignGuild,
    channelId,
    foreignChannel,
    unknownId,
    orphanId,
    check,
    deletes,
    internal,
} from '../../support/dashboard';

const guild = [['guild', guildId]];
const reads = [...guild, ['list', '11'], ['fetch', '22']];
const denied = {
    error: 'You do not have Manage Webhooks on either linked guild',
};
const missing = { error: 'Guild link not found' };
const create = 'POST /api/channel-links';
const body = {
    guildLinkId: guildId,
    discordChannelId: '33',
    fluxerChannelId: '44',
};
const remove = 'DELETE /api/channel-links/';
const lookup = [['channel', channelId], ...guild];
const deletion = [...lookup, ...deletes, ['removeChannel', '11', 'short']];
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
    const status = id === foreignGuild ? 403 : 404;
    const error = id === foreignGuild ? denied : missing;
    const calls = [['guild', id]];
    for (const [path] of routes)
        check(path.replace(guildId, id), {}, status, error, calls);
    check(create, { body: { ...body, guildLinkId: id } }, status, error, calls);
}
for (const id of ['!', unknownId])
    check(remove + id, {}, 404, { error: 'Channel link not found' }, [
        ['channel', id],
    ]);
check(remove + foreignChannel, {}, 403, denied, [
    ['channel', foreignChannel],
    ['guild', foreignGuild],
]);
check(remove + orphanId, {}, 404, missing, [
    ['channel', orphanId],
    ['guild', 'missing'],
]);
for (const field of Object.keys(body))
    check(create, { body: { ...body, [field]: '' } }, 400, {
        error: 'guildLinkId, discordChannelId and fluxerChannelId are required',
    });
check(create, {}, 500, internal);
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
for (const [path] of routes)
    check(path, { fail: 'fetch' }, 500, internal, reads);
check(create, { body, fail: 'fetch' }, 500, internal, reads);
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
    const attempted = [...reads, ...insert.slice(0, index + 1)];
    check(create, { body, fail }, 500, { error: 'offline' }, attempted);
    const failure = { ...match, error: 'offline' };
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
    { fail: 'removeChannel' },
    500,
    { error: 'offline' },
    deletion
);

// A repository can reject a malformed UUID instead of returning no row.
for (const [path] of routes) {
    check(path.replace(guildId, '!'), { fail: 'guild' }, 500, internal, [
        ['guild', '!'],
    ]);
    check(path.replace(guildId, unknownId), { user: 'guest' }, 404, missing, [
        ['guild', unknownId],
    ]);
}
check(
    create,
    { body: { ...body, guildLinkId: '!' }, fail: 'guild' },
    500,
    internal,
    [['guild', '!']]
);
check(
    create,
    { body: { ...body, guildLinkId: unknownId }, user: 'guest' },
    404,
    missing,
    [['guild', unknownId]]
);
check(remove + '!', { fail: 'channel' }, 500, internal, [['channel', '!']]);
check(
    remove + unknownId,
    { user: 'guest' },
    404,
    { error: 'Channel link not found' },
    [['channel', unknownId]]
);
check(remove + channelId, { fail: 'guild' }, 500, internal, lookup);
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

import { check, sessions, internal } from '../../support/dashboard';
const path = 'GET /api/admin/stats';
for (const user of [...sessions, 'neither', 'onlyD', 'onlyF'] as const)
    check(path, { user }, 403, { error: 'Bot owner only' });
const calls = [
    'guildsD',
    'guildsF',
    'usersD',
    'usersF',
    'pingD',
    'pingF',
    'stats',
].map((name) => [name]);
const stats = {
    discordGuildCount: 1,
    fluxerGuildCount: 2,
    discordUserCount: 10,
    fluxerUserCount: 20,
    discordPingMs: null,
    fluxerPingMs: 20,
    channelLinksCount: 3,
    messageLinksCount: 4,
    uptimeSeconds: 123,
    memoryUsageMB: 12,
    gitCommit: 'abc',
    repoUrl: 'repo',
    discordHealthy: true,
    fluxerHealthy: true,
};
check(path, { user: 'ownerD' }, 200, stats, calls);
check(
    path,
    { user: 'ownerF', offline: true },
    200,
    { ...stats, fluxerHealthy: false },
    calls
);
check(path, { user: 'ownerD', fail: 'stats' }, 500, internal, calls);
check('GET /api/unknown', {}, 404, { error: 'Not found' });
check('GET /api/unknown', { user: 'ownerF' }, 404, { error: 'Not found' });
check('GET /api/admin/unknown', { user: 'guest' }, 404, { error: 'Not found' });

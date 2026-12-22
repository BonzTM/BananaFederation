import { check, identity, loginTime, sessions } from '../../support/dashboard';

const root = '/api/auth/';
for (const platform of ['discord', 'fluxer']) {
    const discord = platform === 'discord';
    const host = discord ? 'discord.com' : 'web.fluxer.app';
    const client = discord ? '10' : '20';
    const state = '01'.repeat(16);
    const path = 'GET ' + root + platform;
    const url =
        'https://' +
        host +
        '/oauth2/authorize?client_id=' +
        client +
        '&redirect_uri=https%3A%2F%2Flocal.test%2Fapi%2Fauth%2F' +
        platform +
        '%2Fcallback&response_type=code&scope=identify+guilds&state=' +
        state;
    const callback = path + '/callback?';
    const valid = 'state=' + (discord ? 'ds' : 'fs');
    const request = callback + valid + '&code=example';
    const exchange = [
        ['consume', platform],
        [platform, 'example'],
    ];
    for (const user of sessions) {
        check(
            path + '/login',
            { user },
            302,
            'Found. Redirecting to ' + url,
            [
                [
                    'set',
                    'oauthState',
                    { discord: 'ds', fluxer: 'fs', [platform]: state },
                ],
            ],
            url
        );
        check(
            request,
            { user },
            302,
            'Found. Redirecting to /',
            [
                ...exchange,
                [
                    'set',
                    platform,
                    { ...identity(discord), loggedInAt: loginTime },
                ],
            ],
            '/'
        );
    }
    for (const query of [
        valid,
        'code=x',
        'state=wrong&code=x',
        valid + '&code=x&code=y',
        valid + '&state=x&code=x',
        'state=' + (discord ? 'fs' : 'ds') + '&code=x',
    ])
        check(
            callback + query,
            {},
            400,
            'Invalid OAuth state or missing code.'
        );
    const message = (discord ? 'Discord' : 'Fluxer') + ' login failed.';
    check(request, { fail: platform }, 500, message, exchange);
    check(callback + valid + '&code=', { fail: platform }, 500, message, [
        ['consume', platform],
        [platform, ''],
    ]);
}

const discord = { id: '1', username: 'D', avatarUrl: null };
const fluxer = { id: '2', username: 'F', avatarUrl: null };
for (const user of [...sessions, 'ownerD', 'ownerF', 'neither'] as const) {
    const d =
        user === 'ownerD'
            ? { ...discord, id: '9' }
            : ['guest', 'fluxer', 'ownerF'].includes(user)
              ? null
              : discord;
    const f =
        user === 'ownerF'
            ? { ...fluxer, id: '8' }
            : ['guest', 'discord', 'ownerD'].includes(user)
              ? null
              : fluxer;
    check('GET ' + root + 'me', { user }, 200, {
        discord: d,
        fluxer: f,
        isOwner: user.startsWith('owner'),
    });
    check('POST ' + root + 'logout', { user }, 204, '', [['destroy']]);
    check(
        'POST ' + root + 'logout',
        { user, fail: 'destroy' },
        500,
        { error: 'Logout failed' },
        [['destroy']]
    );
}

import { check, sessions } from '../../support/dashboard';

const path = 'GET /api/invite-link?';
for (const query of ['', 'platform=x', 'platform=discord&platform=fluxer'])
    check(path + query, {}, 400, {
        error: 'platform must be discord or fluxer',
    });
for (const platform of ['discord', 'fluxer']) {
    const request = path + 'platform=' + platform;
    const base =
        platform === 'discord'
            ? 'https://discord.com/oauth2/authorize?client_id=10&permissions=536947712&integration_type=0&scope=bot'
            : 'https://web.fluxer.app/oauth2/authorize?client_id=20&scope=bot&permissions=536947712';
    const invalid = { error: 'guildId must contain 15 to 25 digits' };
    for (const user of [...sessions, 'neither', 'onlyD', 'onlyF'] as const) {
        check(request, { user }, 200, { url: base });
        for (const prefix of platform === 'discord'
            ? ['11', '77', '99']
            : ['22', '88', '99']) {
            check(request + '&guildId=' + prefix, { user }, 400, invalid);
            const id = prefix.padEnd(15, '0');
            check(request + '&guildId=' + id, { user }, 200, {
                url: base + '&guild_id=' + id + '&disable_guild_select=true',
            });
        }
    }
    check(request + '&guildId=1&guildId=2', {}, 400, invalid);
    check(
        request + '&guildId=bad%26extra%3D1',
        { user: 'guest' },
        400,
        invalid
    );
    for (const id of [
        '',
        '1'.repeat(14),
        '1'.repeat(26),
        '1'.repeat(15) + '%26x%3D1',
        'a'.repeat(15),
    ])
        check(request + '&guildId=' + id, {}, 400, invalid);
    const max = '1'.repeat(25);
    check(request + '&guildId=' + max, {}, 200, {
        url: base + '&guild_id=' + max + '&disable_guild_select=true',
    });
}

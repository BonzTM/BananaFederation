import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import {
    denied,
    footer,
    info,
    missing,
    notice,
    platforms,
    report,
    timestamp,
    unavailable,
    type Invocation,
    type Platform,
} from '../../support/reportCommand';

function metrics(guilds: number, users: number, ping: number) {
    return {
        getGuildCount: () => guilds,
        getUserCount: () => users,
        getPing: async () => ping,
    };
}

interface StatsOptions extends Invocation {
    uptime?: number;
    zero?: boolean;
    unknown?: boolean;
    failed?: boolean;
}

function stats(t: TestContext, platform: Platform, options: StatsOptions = {}) {
    const { zero, unknown, failed, uptime = 93784.9 } = options;
    const count = (value: number) => (unknown ? NaN : zero ? 0 : value);
    const db = {
        getStats: failed
            ? unavailable
            : async () => ({
                  channelLinksCount: zero ? 0 : 51,
                  messageLinksCount: zero ? 0 : 62,
              }),
    };
    t.mock.method(process, 'uptime', () => uptime);
    return report(t, platform, 'Stats', options, [
        {},
        metrics(count(12), count(34), count(56)),
        metrics(count(21), count(43), count(65)),
        db,
    ]);
}

const field = (name: string, value: string, inline = true) => ({
    name,
    value,
    inline,
});
const hosted = 'https://web.fluxer.app';
function invite(origin: string) {
    return field(
        'Invite',
        `[Fluxer](${origin}/oauth2/authorize?client_id=456&scope=bot&permissions=536947712) | [Discord](https://discord.com/oauth2/authorize?client_id=123&permissions=536947712&integration_type=0&scope=bot)`,
        false
    );
}

for (const platform of platforms) {
    function reply(fields: ReturnType<typeof field>[], showFooter = false) {
        const embed = {
            title: 'BananaFederation Stats',
            fields,
            color: info,
            timestamp,
            ...(platform === 'Fluxer' ? { description: null } : {}),
            ...(showFooter ? { footer: footer(platform, 'stats') } : {}),
        };
        return [{ reply: { embeds: [embed] } }];
    }

    it(
        platform +
            ' stats shows both services, linked build and two uptime units',
        async (t) => {
            const command = stats(t, platform, {
                build: 'linked',
                footer: true,
            });
            await command.run();
            assert.deepEqual(
                command.output(),
                reply(
                    [
                        field('Fluxer Guilds', '21'),
                        field('Discord Guilds', '12'),
                        field('Fluxer Users', '43'),
                        field('Discord Users', '34'),
                        field('Channel Links', '51'),
                        field('Message Links', '62'),
                        field('Latency', 'Discord: 56ms | Fluxer: 65ms', false),
                        field('Uptime', '1d 2h'),
                        field('Memory Usage', '42.5 MB'),
                        field(
                            'Build',
                            '[`abc1234`](https://example.org/project/commit/abc123456789)'
                        ),
                        invite(hosted),
                    ],
                    true
                )
            );
        }
    );

    it(
        platform + ' stats preserves zero values and self-hosted invite',
        async (t) => {
            const command = stats(t, platform, {
                zero: true,
                uptime: 0,
                heap: 0,
                hostedElsewhere: true,
            });
            await command.run();
            assert.deepEqual(
                command.output(),
                reply([
                    field('Fluxer Guilds', '0'),
                    field('Discord Guilds', '0'),
                    field('Fluxer Users', '0'),
                    field('Discord Users', '0'),
                    field('Channel Links', '0'),
                    field('Message Links', '0'),
                    field('Latency', 'Discord: 0ms | Fluxer: 0ms', false),
                    field('Uptime', '0s'),
                    field('Memory Usage', '0 MB'),
                    field('Build', 'N/A'),
                    invite('https://chat.example.org'),
                ])
            );
        }
    );

    for (const [uptime, duration] of [
        [3602.9, '1h 2s'],
        [123, '2m 3s'],
        [59.99, '59s'],
    ] as const) {
        it(
            platform + ' stats renders unavailable metrics and ' + duration,
            async (t) => {
                const command = stats(t, platform, {
                    unknown: true,
                    uptime,
                    build: 'hash',
                });
                await command.run();
                assert.deepEqual(
                    command.output(),
                    reply([
                        field('Fluxer Guilds', 'N/A'),
                        field('Discord Guilds', 'N/A'),
                        field('Fluxer Users', 'N/A'),
                        field('Discord Users', 'N/A'),
                        field('Channel Links', '51'),
                        field('Message Links', '62'),
                        field(
                            'Latency',
                            'Discord: N/A | Fluxer: Not Yet Supported',
                            false
                        ),
                        field('Uptime', duration),
                        field('Memory Usage', '42.5 MB'),
                        field('Build', '`abc1234`'),
                        invite(hosted),
                    ])
                );
            }
        );
    }

    for (const options of [
        { member: 'denied' },
        { member: 'null' },
        { member: 'throws' },
        { dm: true },
    ] as const) {
        it(
            platform +
                ' stats rejects ' +
                ('member' in options ? options.member : 'DM'),
            async (t) => {
                const command = stats(t, platform, options);
                await command.run();
                assert.deepEqual(
                    command.output(),
                    notice(
                        'member' in options && options.member === 'denied'
                            ? denied
                            : missing
                    )
                );
            }
        );
    }

    it(
        platform + ' stats logs database failure and replies without details',
        async (t) => {
            const command = stats(t, platform, { failed: true });
            await command.run();
            assert.deepEqual(
                command.output(),
                notice('Could not load statistics. Try again later.')
            );
            assert.deepEqual(command.errors, [
                ['Statistics query failed:', new Error('offline')],
            ]);
        }
    );
}

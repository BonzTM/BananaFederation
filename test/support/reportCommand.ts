import { type TestContext } from 'node:test';
import { modules } from './platformFakes';

export const platforms = ['Discord', 'Fluxer'] as const;
export type Platform = (typeof platforms)[number];
export const timestamp = '2025-01-02T15:04:05.000Z';
export const info = 0x9b59b6;
export const error = 0xed4245;
export const warning = 0xfee75c;
export const selfHosted = 'https://chat.example.org';
export const denied =
    'You need the `Manage Webhooks` permission to use this command.';
export const missing = 'Could not fetch your member information.';

export interface Invocation {
    owner?: boolean;
    dm?: boolean;
    closed?: boolean;
    member?: 'denied' | 'null' | 'throws';
    hostedElsewhere?: boolean;
    footer?: boolean;
    build?: 'linked' | 'hash';
    heap?: number;
}

export async function unavailable(): Promise<never> {
    throw new Error('offline');
}

function messageFor(
    platform: Platform,
    content: string,
    options: Invocation,
    output: unknown[]
) {
    const fetchMember = async () => {
        if (options.member === 'throws') return unavailable();
        if (options.member === 'null') return null;
        return {
            permissions: {
                has: (flag: bigint) =>
                    flag === BigInt(536870912) && options.member !== 'denied',
            },
        };
    };
    const guild = options.dm
        ? null
        : { members: { fetch: fetchMember }, fetchMember };
    const avatar = () => 'https://example.org/icon.png';
    return {
        content,
        guild,
        guildId: options.dm ? null : platform === 'Discord' ? '11' : '22',
        inGuild: () => !!guild,
        resolveGuild: async () => guild,
        author: {
            username: 'Sam',
            id: options.owner ? '1' : '2',
            avatarURL: avatar,
            displayAvatarURL: avatar,
            createDM: options.closed
                ? unavailable
                : async () => ({
                      send: async (dm: unknown) => {
                          output.push({ dm });
                      },
                  }),
        },
        reply: async (reply: unknown) => {
            output.push({ reply });
        },
    };
}

type Handler = new (...services: unknown[]) => {
    handleCommand(
        message: unknown,
        command: string,
        ...args: string[]
    ): Promise<void>;
};

export function loadHandler(
    t: TestContext,
    platform: Platform,
    command: 'List' | 'Stats' | 'Link' | 'Unlink' | 'Autolink',
    options: Invocation,
    logger?: object
) {
    const { load, replace } = modules(t);
    if (logger) replace('../../src/core/logger/logger', logger);
    replace('../../src/core/config/env', {
        COMMAND_PREFIX: '!b ',
        DELETE_INVOCATION: options.footer ?? false,
        DISCORD_OWNER_ID: '1',
        FLUXER_OWNER_ID: '1',
        DISCORD_APP_ID: '123',
        FLUXER_APP_ID: '456',
        FLUXER_BASE_URL: options.hostedElsewhere ? selfHosted + '/' : undefined,
        GIT_COMMIT: options.build ? 'abc123456789' : undefined,
        REPO_URL:
            options.build === 'linked'
                ? 'https://example.org/project'
                : undefined,
    });
    replace('../../src/core/util/memory', {
        getHeapUsageMB: () => options.heap ?? 42.5,
    });
    load('../../src/core/commands/' + platform + 'CommandHandler');
    const path =
        '../../src/modules/links/commands/' +
        platform.toLowerCase() +
        '/' +
        command +
        platform +
        'CommandHandler';
    return (load(path) as { default: Handler }).default;
}

export function report(
    t: TestContext,
    platform: Platform,
    command: 'List' | 'Stats',
    options: Invocation,
    services: unknown[],
    ...args: string[]
) {
    const errors: unknown[][] = [];
    const Handler = loadHandler(t, platform, command, options, {
        error: (...args: unknown[]) => errors.push(args),
        warn: () => undefined,
    });
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(timestamp) });
    const output: unknown[] = [];
    const content = ['!b', command.toLowerCase(), ...args].join(' ');
    const message = messageFor(platform, content, options, output);
    const handler = new Handler(...services);
    return {
        errors,
        run: () =>
            handler.handleCommand(message, command.toLowerCase(), ...args),
        // Compare the complete wire payload, including the SDK's footer serialization.
        output: (): unknown => JSON.parse(JSON.stringify(output)),
    };
}

export function footer(platform: Platform, content: string) {
    const time = new Date(timestamp).toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
    });
    return {
        text:
            'Sam used !b ' +
            content +
            (platform === 'Fluxer' ? ' • ' + time : ''),
        icon_url: 'https://example.org/icon.png',
    };
}

export function notice(description: string, color = error) {
    return [{ reply: { embeds: [{ description, color, timestamp }] } }];
}

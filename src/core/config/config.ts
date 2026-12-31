import { z } from 'zod';
import { SEND_INTERVAL_MS } from '../platforms/limits';
import { DEFAULT_COMMAND_PREFIX } from '../commands/commandPrefix';
import { buildMetadata } from './buildMetadata';
import type { ModulesConfig } from './modules';

type Env = Readonly<NodeJS.ProcessEnv>;
const text = z.string().default('');
const trimmed = text.transform((value) => value.trim());
export const platformId = /^\d{15,25}$/;
const identifier = text.refine(
    (value) => !value || platformId.test(value),
    'must contain 15 to 25 digits'
);
const truth = ['true', '1', 'yes'];
const literals = [...truth, 'false', '0', 'no'];
function flag(fallback = false) {
    // Three switches treated padded true as false while others enabled it.
    // Trimming could silently turn a feature on.
    return text
        .transform((value) => value.toLowerCase())
        .refine((value) => !value || literals.includes(value), {
            error: (issue) =>
                typeof issue.input === 'string' &&
                issue.input.trim() !== issue.input
                    ? 'is invalid (remove surrounding spaces)'
                    : 'must be one of ' + literals.join(', '),
        })
        .transform((value) => (value ? truth.includes(value) : fallback));
}

function integer(min: number, max: number, port = false) {
    return z
        .string()
        .refine(
            (value) => {
                const number = Number(value);
                return /^\+?\d+$/.test(value) && number >= min && number <= max;
            },
            `must be a ${port ? 'port' : 'whole number'} from ${min} to ${max}`
        )
        .transform(Number);
}

const portSchema = integer(1, 65535, true);
function numberSetting(
    schema: typeof portSchema,
    fallback: number,
    emptyIsUnset = true
) {
    return z.preprocess((value) => {
        if (value === undefined) return String(fallback);
        if (typeof value !== 'string' || (!emptyIsUnset && value === ''))
            return value;
        return value.trim() || String(fallback);
    }, schema);
}

// Maintenance tools reject an explicitly empty port.
export const toolPortSchema = numberSetting(portSchema, 5432, false);
const port = numberSetting(portSchema, 5432);
const count = numberSetting(integer(0, Number.MAX_SAFE_INTEGER), 0);
function isHttp(value: string) {
    return (
        /^https?:\/\/[^/\s]/i.test(value) &&
        !/[\s\\]/.test(value) &&
        URL.canParse(value)
    );
}

const url = text.refine(
    (value) => !value || isHttp(value),
    'must be an HTTP or HTTPS URL'
);
function discovery(value: string) {
    if (!value) return true;
    if (!isHttp(value) || /[?#]/.test(value)) return false;
    const { username, password } = new URL(value);
    return !username && !password && !/^https?:\/\/[^/]*@/i.test(value);
}

function proxy(value: string) {
    if (!value) return 1;
    if (value === 'true' || value === 'false') return value === 'true';
    return /^-?\d+$/.test(value) ? Number(value) : value;
}

const ids = text.transform(
    (value) => new Set(value.split(/[\s,]+/).filter(Boolean))
);
const platformIds = ids.refine(
    (values) => [...values].every((value) => platformId.test(value)),
    'must contain only IDs of 15 to 25 digits'
);
const reviewError = 'accepts at most 50 Discord IDs of 15 to 25 digits';
export const DEFAULT_ARCHIVE_MIN_FREE_GB = 20;
export const dialectSchema = text
    .transform((value) => value || 'postgres')
    .refine((value): value is 'postgres' => value === 'postgres', {
        error: (issue) =>
            issue.input === 'sqlite'
                ? 'SQLite is no longer supported. PostgreSQL is required. See docs/installation.md#from-sqlite'
                : 'must be postgres',
    });
const moduleFields = {
    BF_ADDONS_ENABLED: flag(),
    BF_ADDON_GUILD_SYNC: flag(),
    BF_ADDON_IDENTITY: flag(),
    BF_ADDON_HISTORY: flag(),
    BF_ADDON_ARCHIVE: flag(),
    BF_ADDON_NAME_SYNC: flag(),
    BF_ADDON_MESSAGE_OWNERSHIP: flag(),
    BF_ADDON_AFK_MOVER: flag(),
    BF_AFK_CHANNEL_ID: trimmed.refine(
        (value) => !value || platformId.test(value),
        'must contain 15 to 25 digits'
    ),
    BF_AFK_TIMEOUT_MINUTES: numberSetting(integer(1, 1440), 15),
    BF_AFK_EXCLUDE_CHANNELS: platformIds,
    BF_AFK_DRY_RUN: flag(true),
    BF_ADDONS_ALLOW_APPLY: flag(),
    BF_ADDONS_MODE: trimmed
        .transform((value) => value.toLowerCase() || 'dry-run')
        .refine(
            (mode): mode is 'read-only' | 'dry-run' =>
                mode === 'read-only' || mode === 'dry-run',
            {
                error: (issue) =>
                    issue.input === 'apply'
                        ? 'BF_ADDONS_MODE=apply is not accepted from the environment. Set BF_ADDONS_ALLOW_APPLY=true, then switch apply on per server with the sync command.'
                        : 'must be one of read-only, dry-run',
            }
        ),
    BF_ADDONS_EXCLUDE_CHANNELS: platformIds,
    BF_ARCHIVE_RECONCILE_CHANNELS: ids.refine(
        (values) =>
            values.size <= 50 &&
            [...values].every((value) => platformId.test(value)),
        reviewError
    ),
    BF_ADDONS_RESET_USER_ID: trimmed.refine(
        (value) => !value || platformId.test(value),
        'must contain 15 to 25 digits'
    ),
    BF_HISTORY_INLINE_MAX: numberSetting(integer(0, 10000000), 0),
    BF_HISTORY_SEND_INTERVAL_MS: numberSetting(
        integer(0, 60000),
        SEND_INTERVAL_MS
    ),
    BF_ARCHIVE_DIR: trimmed,
    BF_ARCHIVE_MIN_FREE_GB: numberSetting(
        integer(0, 100000),
        DEFAULT_ARCHIVE_MIN_FREE_GB
    ),
    BF_FLUXER_DB_HOST: trimmed,
    BF_FLUXER_DB_PORT: port,
    BF_FLUXER_DB_NAME: trimmed,
    BF_FLUXER_DB_USER: trimmed,
    BF_FLUXER_DB_PASS: text,
};
type Addons = Pick<Settings, keyof typeof moduleFields>;
function checkAddons(v: Addons, ctx: z.RefinementCtx) {
    if (v.BF_ADDONS_ENABLED !== true) return;
    if (
        v.BF_ADDON_MESSAGE_OWNERSHIP &&
        (!v.BF_ADDON_IDENTITY || !v.BF_ADDON_NAME_SYNC)
    )
        ctx.addIssue({
            code: 'custom',
            message:
                'BF_ADDON_MESSAGE_OWNERSHIP needs BF_ADDON_IDENTITY and BF_ADDON_NAME_SYNC',
        });
    if (v.BF_ADDON_AFK_MOVER === true && !v.BF_AFK_CHANNEL_ID)
        ctx.addIssue({
            code: 'custom',
            message:
                'BF_ADDON_AFK_MOVER needs BF_AFK_CHANNEL_ID set to a Fluxer voice channel ID',
        });
    if (v.BF_ADDON_ARCHIVE === true && !v.BF_ARCHIVE_DIR.startsWith('/'))
        ctx.addIssue({
            code: 'custom',
            message:
                'BF_ADDON_ARCHIVE needs BF_ARCHIVE_DIR set to an absolute path',
        });
    if (
        v.BF_ADDON_NAME_SYNC === true &&
        (!v.BF_FLUXER_DB_HOST || !v.BF_FLUXER_DB_PASS)
    )
        ctx.addIssue({
            code: 'custom',
            path: [
                v.BF_FLUXER_DB_HOST ? 'BF_FLUXER_DB_PASS' : 'BF_FLUXER_DB_HOST',
            ],
            message:
                'BF_ADDON_NAME_SYNC needs BF_FLUXER_DB_HOST and BF_FLUXER_DB_PASS (or BF_FLUXER_DB_PASS_FILE)',
        });
}

function fluxerDatabase(v: Addons) {
    return {
        host: v.BF_FLUXER_DB_HOST,
        port: v.BF_FLUXER_DB_PORT,
        database: v.BF_FLUXER_DB_NAME || 'fluxer',
        user: v.BF_FLUXER_DB_USER || 'bananafederation_bridge',
        password: v.BF_FLUXER_DB_PASS,
    };
}

function afk(v: Addons) {
    return {
        channelId: v.BF_AFK_CHANNEL_ID,
        timeoutMs: v.BF_AFK_TIMEOUT_MINUTES * 60_000,
        excludedChannels: v.BF_AFK_EXCLUDE_CHANNELS,
        dryRun: v.BF_AFK_DRY_RUN,
    };
}

function modules(v: Addons): ModulesConfig {
    const enabled = v.BF_ADDONS_ENABLED;
    const base = {
        enabled,
        guildSync: enabled && v.BF_ADDON_GUILD_SYNC,
        history: enabled && v.BF_ADDON_HISTORY,
        identity: enabled && v.BF_ADDON_IDENTITY,
        allowApply: enabled && v.BF_ADDONS_ALLOW_APPLY,
    };
    if (!enabled)
        return { ...base, initialMode: 'dry-run', excludedChannels: new Set() };
    return {
        ...base,
        initialMode: v.BF_ADDONS_MODE,
        excludedChannels: v.BF_ADDONS_EXCLUDE_CHANNELS,
        archive: v.BF_ADDON_ARCHIVE,
        nameSync: v.BF_ADDON_NAME_SYNC,
        messageOwnership: v.BF_ADDON_MESSAGE_OWNERSHIP,
        afkMover: v.BF_ADDON_AFK_MOVER,
        ...(v.BF_ADDON_AFK_MOVER ? { afk: afk(v) } : {}),
        historyInlineMax: v.BF_HISTORY_INLINE_MAX,
        historySendIntervalMs: v.BF_HISTORY_SEND_INTERVAL_MS,
        archiveMinFreeGb: v.BF_ARCHIVE_MIN_FREE_GB,
        ...(v.BF_ARCHIVE_DIR ? { archiveDir: v.BF_ARCHIVE_DIR } : {}),
        ...(v.BF_ARCHIVE_RECONCILE_CHANNELS.size
            ? { archiveReviewChannels: v.BF_ARCHIVE_RECONCILE_CHANNELS }
            : {}),
        ...(v.BF_ADDONS_RESET_USER_ID
            ? { resetUserId: v.BF_ADDONS_RESET_USER_ID }
            : {}),
        ...(v.BF_ADDON_NAME_SYNC ? { fluxerDb: fluxerDatabase(v) } : {}),
    };
}

const recovery = {
    BF_RELAY_CATCH_UP: flag(true),
    BF_RELAY_CATCH_UP_MAX_AGE_HOURS: numberSetting(integer(1, 168), 24),
    BF_RELAY_CATCH_UP_MAX_MESSAGES: numberSetting(integer(1, 100), 100),
};
function catchUp(v: Settings) {
    const enabled = v.BF_RELAY_CATCH_UP;
    return {
        enabled,
        maxAgeMs: (enabled ? v.BF_RELAY_CATCH_UP_MAX_AGE_HOURS : 24) * 3600000,
        maxMessages: enabled ? v.BF_RELAY_CATCH_UP_MAX_MESSAGES : 100,
    };
}

const token = text.refine(Boolean, 'is not set');
const settings = z.object({
    BF_FLUXER_TOKEN: token,
    BF_DISCORD_TOKEN: token,
    NODE_ENV: text,
    BF_CONFIG_PATH: text,
    BF_COMMAND_PREFIX: text,
    BF_FLUXER_APP_ID: identifier,
    BF_DISCORD_APP_ID: identifier,
    BF_DISCORD_OWNER_ID: identifier,
    BF_FLUXER_OWNER_ID: identifier,
    BF_DISCORD_HEALTH_URL: url,
    BF_FLUXER_HEALTH_URL: url,
    BF_DISCORD_HEALTH_TOKEN: text,
    BF_FLUXER_HEALTH_TOKEN: text,
    BF_DB_DIALECT: dialectSchema,
    BF_DB_NAME: text,
    BF_DB_USER: text,
    BF_DB_PASS: text,
    BF_DB_HOST: text,
    BF_DB_PORT: port,
    BF_METRICS_PORT: numberSetting(portSchema, 9091),
    BF_QUEUE_TTL_MS: numberSetting(integer(1, Number.MAX_SAFE_INTEGER), 300000),
    BF_FLUXER_GUILD_CACHE_LIMIT: count,
    BF_FLUXER_CHANNEL_CACHE_LIMIT: count,
    BF_DELETE_INVOCATION: flag(),
    BF_RELAY_TYPING: flag(),
    BF_DISABLE_MESSAGE_QUEUE: flag(),
    BF_FLUXER_AUTODISCOVERY_DOMAIN: text.refine(discovery, {
        error: (issue) =>
            typeof issue.input === 'string' &&
            !/^https?:\/\//i.test(issue.input)
                ? 'requires a scheme. Add http:// or https://, for example https://chat.example.com.'
                : 'must be an HTTP or HTTPS URL without credentials, query or fragment',
    }),
    BF_FLUXER_BASE_URL: url,
    BF_FLUXER_API_URL: url,
    BF_FLUXER_MEDIA_URL: url,
    BF_FLUXER_STATIC_CDN_URL: url,
    BF_FLUXER_INVITE_URL: url,
    BF_ENABLE_WEB_DASHBOARD: flag(),
    BF_WEB_PORT: numberSetting(portSchema, 9092),
    BF_WEB_PUBLIC_URL: url,
    BF_SESSION_SECRET: text,
    BF_WEB_TRUST_PROXY: text.transform(proxy),
    BF_DISCORD_CLIENT_SECRET: text,
    BF_FLUXER_CLIENT_SECRET: text,
    GIT_COMMIT: text,
    REPO_URL: text,
    ...moduleFields,
    ...recovery,
});
type Settings = z.output<typeof settings>;
function health(base: string, secret: string) {
    return base && secret
        ? base.replace(/\/$/, '') + '/' + secret
        : base || null;
}

function endpoints(v: Settings) {
    const base = v.BF_FLUXER_BASE_URL.replace(/\/$/, '');
    const derived = (suffix: string) => (base ? base + '/' + suffix : null);
    return {
        DISCORD_HEALTH_URL: health(
            v.BF_DISCORD_HEALTH_URL,
            v.BF_DISCORD_HEALTH_TOKEN
        ),
        FLUXER_HEALTH_URL: health(
            v.BF_FLUXER_HEALTH_URL,
            v.BF_FLUXER_HEALTH_TOKEN
        ),
        AUTODISCOVERY_FLUXER_DOMAIN: v.BF_FLUXER_AUTODISCOVERY_DOMAIN || null,
        FLUXER_BASE_URL: v.BF_FLUXER_BASE_URL || null,
        FLUXER_API_URL: v.BF_FLUXER_API_URL || derived('api'),
        FLUXER_MEDIA_URL: v.BF_FLUXER_MEDIA_URL || derived('media'),
        FLUXER_STATIC_CDN_URL: v.BF_FLUXER_STATIC_CDN_URL || derived('static'),
        FLUXER_INVITE_URL: v.BF_FLUXER_INVITE_URL || derived('invite'),
        WEB_PUBLIC_URL: (
            v.BF_WEB_PUBLIC_URL || 'http://localhost:' + v.BF_WEB_PORT
        ).replace(/\/$/, ''),
    };
}

function database(v: Settings) {
    return {
        DB_DIALECT: v.BF_DB_DIALECT,
        DB_NAME: v.BF_DB_NAME || 'bananafederation',
        DB_USER: v.BF_DB_USER || 'bananafederation_user',
        DB_PASS: v.BF_DB_PASS,
        DB_HOST: v.BF_DB_HOST || 'localhost',
        DB_PORT: v.BF_DB_PORT,
    };
}

function resolve(v: Settings) {
    const metadata = buildMetadata(v.GIT_COMMIT, v.REPO_URL);
    return Object.freeze({
        ...endpoints(v),
        MODULES: Object.freeze(modules(v)),
        CATCH_UP: Object.freeze(catchUp(v)),
        isProduction: v.NODE_ENV === 'production',
        CONFIG_PATH: v.BF_CONFIG_PATH || './config/bananafederation',
        COMMAND_PREFIX: v.BF_COMMAND_PREFIX || DEFAULT_COMMAND_PREFIX,
        FLUXER_TOKEN: v.BF_FLUXER_TOKEN,
        DISCORD_TOKEN: v.BF_DISCORD_TOKEN,
        FLUXER_APP_ID: v.BF_FLUXER_APP_ID,
        DISCORD_APP_ID: v.BF_DISCORD_APP_ID,
        DISCORD_OWNER_ID: v.BF_DISCORD_OWNER_ID || null,
        FLUXER_OWNER_ID: v.BF_FLUXER_OWNER_ID || null,
        ...database(v),
        METRICS_PORT: v.BF_METRICS_PORT,
        QUEUE_TTL_MS: v.BF_QUEUE_TTL_MS,
        FLUXER_GUILD_CACHE_LIMIT: v.BF_FLUXER_GUILD_CACHE_LIMIT,
        FLUXER_CHANNEL_CACHE_LIMIT: v.BF_FLUXER_CHANNEL_CACHE_LIMIT,
        DELETE_INVOCATION: v.BF_DELETE_INVOCATION,
        RELAY_TYPING: v.BF_RELAY_TYPING,
        DISABLE_MESSAGE_QUEUE: v.BF_DISABLE_MESSAGE_QUEUE,
        ENABLE_WEB_DASHBOARD: v.BF_ENABLE_WEB_DASHBOARD,
        WEB_PORT: v.BF_WEB_PORT,
        SESSION_SECRET: v.BF_SESSION_SECRET,
        WEB_TRUST_PROXY: v.BF_WEB_TRUST_PROXY,
        DISCORD_CLIENT_SECRET: v.BF_DISCORD_CLIENT_SECRET,
        FLUXER_CLIENT_SECRET: v.BF_FLUXER_CLIENT_SECRET,
        GIT_COMMIT: metadata.commit,
        REPO_URL: metadata.repository,
    });
}

const schema = settings
    .superRefine(checkAddons)
    .superRefine((v, ctx) => {
        if (v.BF_ENABLE_WEB_DASHBOARD === true && !v.BF_SESSION_SECRET)
            ctx.addIssue({
                code: 'custom',
                message:
                    'BF_SESSION_SECRET is not set — required to run the web dashboard.',
            });
    })
    .transform(resolve);
export type Config = z.output<typeof schema>;
function problem(issue: z.core.$ZodIssue) {
    const name = issue.path[0];
    if (!name || issue.message.startsWith('BF_')) return issue.message;
    if (name === 'BF_FLUXER_TOKEN' || name === 'BF_DISCORD_TOKEN')
        return `Error: ${name} or ${name}_FILE is not set in the environment variables.`;
    return String(name) + ' ' + issue.message;
}
function fileProblem(name: string, path: string, error: unknown) {
    const code =
        error && typeof error === 'object' && 'code' in error
            ? error.code
            : undefined;
    let reason = 'read failed';
    if (code === 'ENOENT') reason = 'not found';
    if (code === 'EISDIR') reason = 'is a directory';
    if (code === 'EACCES' || code === 'EPERM') reason = 'permission denied';
    return `Could not read ${name}_FILE at ${JSON.stringify(path)}: ${reason}.`;
}

const secrets = [
    'BF_FLUXER_TOKEN',
    'BF_DISCORD_TOKEN',
    'BF_DB_PASS',
    'BF_FLUXER_DB_PASS',
    'BF_DISCORD_HEALTH_TOKEN',
    'BF_FLUXER_HEALTH_TOKEN',
] as const;
export function parseConfig(
    env: Env,
    readFile: (path: string, name: string) => string
) {
    const input = { ...env };
    const problems: string[] = [];
    const unreadable = new Set<string>();
    for (const name of secrets) {
        const path = env[name + '_FILE'];
        if (!path) continue;
        try {
            input[name] = readFile(path, name).trim();
        } catch (error) {
            unreadable.add(name);
            problems.push(fileProblem(name, path, error));
        }
    }
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
        for (const issue of parsed.error.issues) {
            if (unreadable.has(String(issue.path[0]))) continue;
            problems.push(problem(issue));
        }
    }
    if (!parsed.success || problems.length)
        return { ok: false, problems } as const;
    return { ok: true, config: parsed.data } as const;
}

const requiredString = z.string().min(1);
export const reviewString = requiredString.refine((value) => !!value.trim());
export const archiveSettings = z.object({
    BF_ARCHIVE_DIR: requiredString,
    BF_DB_DIALECT: dialectSchema,
});

// Each rewrite mode requests these settings once in its own preflight order.
export function rewriteSettings(env: Env, readFile: (path: string) => string) {
    function required(name: string) {
        const path = env[name + '_FILE'];
        const value = path ? readFile(path).trim() : env[name];
        const result = requiredString.safeParse(value);
        if (!result.success) throw new Error(name + ' is not set');
        return result.data;
    }
    function connection(prefix: string) {
        const database = required(prefix + '_NAME');
        const user = required(prefix + '_USER');
        const password = required(prefix + '_PASS');
        const host = required(prefix + '_HOST');
        const portFile = env[prefix + '_PORT_FILE'];
        const rawPort = portFile ? readFile(portFile) : env[prefix + '_PORT'];
        if (rawPort === '') throw new Error(prefix + '_PORT is not set');
        const port = toolPortSchema.safeParse(rawPort);
        if (!port.success)
            throw new Error(prefix + '_PORT must be a port from 1 to 65535');
        return { database, user, password, host, port: port.data };
    }
    return {
        botUserId: () => required('BF_FLUXER_APP_ID'),
        bridge: () => connection('BF_DB'),
        fluxer: () => connection('BF_FLUXER_DB'),
    };
}

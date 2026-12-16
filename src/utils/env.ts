import dotenv from 'dotenv';
import fs from 'fs';
import { buildMetadata } from './buildMetadata';

dotenv.config({ quiet: true });

function resolveFileSecret(varName: string) {
    const filePath = process.env[`${varName}_FILE`];
    if (filePath) {
        try {
            process.env[varName] = fs.readFileSync(filePath, 'utf8').trim();
        } catch (err) {
            console.error(
                `Error: Could not read secret file for ${varName} at "${filePath}": ${(err as Error).message}`
            );
            process.exit(1);
        }
    }
}

resolveFileSecret('BF_FLUXER_TOKEN');
resolveFileSecret('BF_DISCORD_TOKEN');
resolveFileSecret('BF_DB_PASS');
resolveFileSecret('BF_FLUXER_DB_PASS');
resolveFileSecret('BF_DISCORD_HEALTH_TOKEN');
resolveFileSecret('BF_FLUXER_HEALTH_TOKEN');

if (process.env.BF_DISCORD_HEALTH_TOKEN && process.env.BF_DISCORD_HEALTH_URL)
    process.env.BF_DISCORD_HEALTH_URL = `${process.env.BF_DISCORD_HEALTH_URL.replace(/\/$/, '')}/${process.env.BF_DISCORD_HEALTH_TOKEN}`;

if (process.env.BF_FLUXER_HEALTH_TOKEN && process.env.BF_FLUXER_HEALTH_URL)
    process.env.BF_FLUXER_HEALTH_URL = `${process.env.BF_FLUXER_HEALTH_URL.replace(/\/$/, '')}/${process.env.BF_FLUXER_HEALTH_TOKEN}`;

if (!process.env.BF_FLUXER_TOKEN) {
    console.error(
        'Error: BF_FLUXER_TOKEN or BF_FLUXER_TOKEN_FILE is not set in the environment variables.'
    );
    process.exit(1);
}

if (!process.env.BF_DISCORD_TOKEN) {
    console.error(
        'Error: BF_DISCORD_TOKEN or BF_DISCORD_TOKEN_FILE is not set in the environment variables.'
    );
    process.exit(1);
}

export const isProduction = process.env.NODE_ENV === 'production';

export const CONFIG_PATH =
    process.env.BF_CONFIG_PATH || './config/bananafederation';
export const COMMAND_PREFIX = process.env.BF_COMMAND_PREFIX || '!b ';

export const FLUXER_TOKEN = process.env.BF_FLUXER_TOKEN || '';
export const DISCORD_TOKEN = process.env.BF_DISCORD_TOKEN || '';

export const FLUXER_APP_ID = process.env.BF_FLUXER_APP_ID || '';
export const DISCORD_APP_ID = process.env.BF_DISCORD_APP_ID || '';

export const DISCORD_HEALTH_URL = process.env.BF_DISCORD_HEALTH_URL || null;
export const FLUXER_HEALTH_URL = process.env.BF_FLUXER_HEALTH_URL || null;

export const DB_DIALECT = process.env.BF_DB_DIALECT || 'sqlite';
export const DB_NAME = process.env.BF_DB_NAME || 'bananafederation';
export const DB_USER = process.env.BF_DB_USER || 'bananafederation_user';
export const DB_PASS = process.env.BF_DB_PASS || '';
export const DB_HOST = process.env.BF_DB_HOST || 'localhost';
export const DB_PORT = process.env.BF_DB_PORT
    ? Number(process.env.BF_DB_PORT)
    : 5432;

export const METRICS_PORT = process.env.BF_METRICS_PORT
    ? Number(process.env.BF_METRICS_PORT)
    : 9091;

export const QUEUE_TTL_MS = process.env.BF_QUEUE_TTL_MS
    ? Number(process.env.BF_QUEUE_TTL_MS)
    : 5 * 60 * 1000;

export const FLUXER_GUILD_CACHE_LIMIT = process.env.BF_FLUXER_GUILD_CACHE_LIMIT
    ? Number(process.env.BF_FLUXER_GUILD_CACHE_LIMIT)
    : 0;
export const FLUXER_CHANNEL_CACHE_LIMIT = process.env
    .BF_FLUXER_CHANNEL_CACHE_LIMIT
    ? Number(process.env.BF_FLUXER_CHANNEL_CACHE_LIMIT)
    : 0;

function parseBool(value: string | undefined): boolean {
    return ['true', '1', 'yes'].includes((value ?? '').toLowerCase());
}

export const DELETE_INVOCATION = parseBool(process.env.BF_DELETE_INVOCATION);

export const DISABLE_MESSAGE_QUEUE = parseBool(
    process.env.BF_DISABLE_MESSAGE_QUEUE
);

export const DISCORD_OWNER_ID = process.env.BF_DISCORD_OWNER_ID || null;
export const FLUXER_OWNER_ID = process.env.BF_FLUXER_OWNER_ID || null;

export const AUTODISCOVERY_FLUXER_DOMAIN =
    process.env.BF_FLUXER_AUTODISCOVERY_DOMAIN || null;

function getSuffixedFluxerUrl(
    baseUrl: string | null,
    suffix: string
): string | null {
    if (baseUrl === null) return null;
    baseUrl = baseUrl.replace(/\/$/, '') || null;
    return baseUrl ? `${baseUrl}/${suffix}` : null;
}

export const FLUXER_BASE_URL = process.env.BF_FLUXER_BASE_URL || null;
export const FLUXER_API_URL =
    process.env.BF_FLUXER_API_URL ||
    getSuffixedFluxerUrl(FLUXER_BASE_URL, 'api') ||
    null;
export const FLUXER_MEDIA_URL =
    process.env.BF_FLUXER_MEDIA_URL ||
    getSuffixedFluxerUrl(FLUXER_BASE_URL, 'media') ||
    null;
export const FLUXER_STATIC_CDN_URL =
    process.env.BF_FLUXER_STATIC_CDN_URL ||
    getSuffixedFluxerUrl(FLUXER_BASE_URL, 'static') ||
    null;
export const FLUXER_INVITE_URL =
    process.env.BF_FLUXER_INVITE_URL ||
    getSuffixedFluxerUrl(FLUXER_BASE_URL, 'invite') ||
    null;

export const ENABLE_WEB_DASHBOARD = parseBool(
    process.env.BF_ENABLE_WEB_DASHBOARD
);
export const WEB_PORT = process.env.BF_WEB_PORT
    ? Number(process.env.BF_WEB_PORT)
    : 9092;

export const WEB_PUBLIC_URL = (
    process.env.BF_WEB_PUBLIC_URL || `http://localhost:${WEB_PORT}`
).replace(/\/$/, '');

export const SESSION_SECRET = process.env.BF_SESSION_SECRET || '';

function parseTrustProxy(value: string | undefined): boolean | number | string {
    if (!value) return 1;
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (/^-?\d+$/.test(value)) return Number(value);
    return value;
}

export const WEB_TRUST_PROXY = parseTrustProxy(process.env.BF_WEB_TRUST_PROXY);

export const DISCORD_CLIENT_SECRET = process.env.BF_DISCORD_CLIENT_SECRET || '';
export const FLUXER_CLIENT_SECRET = process.env.BF_FLUXER_CLIENT_SECRET || '';

export const { commit: GIT_COMMIT, repository: REPO_URL } = buildMetadata(
    process.env.GIT_COMMIT,
    process.env.REPO_URL
);

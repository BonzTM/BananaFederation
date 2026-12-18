import dotenv from 'dotenv';
import fs from 'fs';
import { parseConfig } from './config';
import { environment } from './source';

function load() {
    dotenv.config({ quiet: true });
    const env = environment();
    const result = parseConfig(env, (path, name) => {
        const value = fs.readFileSync(path, 'utf8').trim();
        env[name] = value;
        return value;
    });
    if (result.ok) return result.config;
    for (const message of result.problems) console.error(message);
    process.exit(1);
}
export const {
    isProduction,
    CONFIG_PATH,
    COMMAND_PREFIX,
    FLUXER_TOKEN,
    DISCORD_TOKEN,
    FLUXER_APP_ID,
    DISCORD_APP_ID,
    DISCORD_HEALTH_URL,
    FLUXER_HEALTH_URL,
    DB_DIALECT,
    DB_NAME,
    DB_USER,
    DB_PASS,
    DB_HOST,
    DB_PORT,
    METRICS_PORT,
    QUEUE_TTL_MS,
    FLUXER_GUILD_CACHE_LIMIT,
    FLUXER_CHANNEL_CACHE_LIMIT,
    DELETE_INVOCATION,
    RELAY_TYPING,
    DISABLE_MESSAGE_QUEUE,
    DISCORD_OWNER_ID,
    FLUXER_OWNER_ID,
    AUTODISCOVERY_FLUXER_DOMAIN,
    FLUXER_BASE_URL,
    FLUXER_API_URL,
    FLUXER_MEDIA_URL,
    FLUXER_STATIC_CDN_URL,
    FLUXER_INVITE_URL,
    ENABLE_WEB_DASHBOARD,
    WEB_PORT,
    WEB_PUBLIC_URL,
    SESSION_SECRET,
    WEB_TRUST_PROXY,
    DISCORD_CLIENT_SECRET,
    FLUXER_CLIENT_SECRET,
    GIT_COMMIT,
    REPO_URL,
    MODULES,
    CATCH_UP,
} = load();

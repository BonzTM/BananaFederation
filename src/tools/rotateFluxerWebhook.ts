import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bridgeStore } from './rotationStore';
class HttpsRequired extends Error {}
import { environment } from '../core/config/source';
import { rewriteSettings } from '../core/config/config';
import { openFluxerDb } from '../modules/fluxer-db/pool';
import { otherSessions } from '../modules/fluxer-db/rewrite/sources';
import { openRotationDatabase } from './reviewDatabase';
import { generateToken, parseRotation, runRotation } from './webhookRotation';

function apiBase(env: NodeJS.ProcessEnv) {
    const base = env.BF_FLUXER_BASE_URL?.replace(/\/$/, '');
    const url = new URL(env.BF_FLUXER_API_URL || (base ? base + '/api' : ''));
    if (url.protocol === 'http:') throw new HttpsRequired();
    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
    )
        throw new Error('Invalid API');
    return url.href.replace(/\/$/, '');
}

function connection(env: NodeJS.ProcessEnv) {
    if (
        env.DEBUG ||
        env.NODE_DEBUG ||
        env.NODE_DEBUG_NATIVE ||
        env.BF_FLUXER_DB_USER === 'postgres'
    )
        throw new Error('Unsafe environment');
    return rewriteSettings(
        {
            ...env,
            BF_FLUXER_DB_USER:
                env.BF_FLUXER_DB_USER || 'bananafederation_bridge',
            BF_FLUXER_DB_NAME: env.BF_FLUXER_DB_NAME || 'fluxer',
            BF_FLUXER_DB_PORT: env.BF_FLUXER_DB_PORT || '5432',
        },
        (path) => readFileSync(path, 'utf8')
    ).fluxer();
}

async function main(args: string[], env: NodeJS.ProcessEnv) {
    const options = parseRotation(args);
    const settings = connection(env);
    const api = options.check ? apiBase(env) : undefined;
    const bridge = openRotationDatabase(env);
    try {
        return await runRotation(
            {
                ...bridgeStore(bridge),
                busy: async () => (await otherSessions(bridge)).length > 0,
                open: () => openFluxerDb(settings, 'bananafederation-rotation'),
                get: fetch,
                generate: () => generateToken(randomBytes(256)),
                write: (line) => console.log(line),
            },
            options,
            api
        );
    } finally {
        await bridge.close();
    }
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv) {
    try {
        return await main(args, env);
    } catch (error) {
        console.error(
            error instanceof HttpsRequired
                ? '{"reason":"https_required"}'
                : '{"reason":"configuration_or_connection"}'
        );
        return 1;
    }
}

if (require.main === module)
    void runCli(process.argv.slice(2), environment()).then((code) => {
        process.exitCode = code;
    });

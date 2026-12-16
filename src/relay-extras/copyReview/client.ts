import { responseJson } from '../../utils/responseJson';
import { readFileSync } from 'node:fs';
import { Routes } from '@fluxerjs/core';
import { validMessageId } from '../../services/relayAttempt';
import { PAGE_SIZE, type ReadCopy, type ReadResult } from './types';

// Match @fluxerjs/rest 3.1's Bot prefix and v1 route construction. Use fetch
// directly to prohibit redirects and automatic retries and cap decoded bytes.
const MAX_BYTES = 512 * 1024;
const REQUEST_MS = 10_000;

function settings(env: NodeJS.ProcessEnv) {
    if (!env.BF_FLUXER_API_URL)
        throw new Error('Explicit Fluxer API origin required');
    const url = new URL(env.BF_FLUXER_API_URL);
    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname.includes('%')
    )
        throw new Error('Invalid API base');
    const token = env.BF_FLUXER_TOKEN_FILE
        ? readFileSync(env.BF_FLUXER_TOKEN_FILE, 'utf8').trim()
        : env.BF_FLUXER_TOKEN;
    if (!token || !/^[!-~]{1,4096}$/.test(token))
        throw new Error('Invalid Fluxer token');
    return { base: url.href.replace(/\/+$/, '') + '/v1', token };
}

async function classify(res: Response): Promise<ReadResult> {
    if (res.status === 401 || res.status === 403)
        return { status: 'inaccessible' };
    if (res.status === 429) return { status: 'throttled' };
    if (res.status !== 200 && res.status !== 404) return { status: 'failed' };
    const message = await responseJson(res, MAX_BYTES);
    if (res.status === 404) {
        const code = (message as { code?: unknown } | null)?.code;
        return {
            status: code === 'UNKNOWN_MESSAGE' ? 'missing' : 'unavailable',
        };
    }
    return { status: 'found', message };
}

function reader(env: NodeJS.ProcessEnv, request: typeof fetch) {
    const { base, token } = settings(env);
    return async (path: string, signal: AbortSignal): Promise<ReadResult> => {
        signal.throwIfAborted();
        const url = base + path;
        try {
            const res = await request(url, {
                method: 'GET',
                redirect: 'error',
                cache: 'no-store',
                headers: {
                    Authorization: 'Bot ' + token,
                    Accept: 'application/json',
                },
                signal: AbortSignal.any([
                    signal,
                    AbortSignal.timeout(REQUEST_MS),
                ]),
            });
            try {
                return await classify(res);
            } finally {
                await res.body?.cancel();
            }
        } catch {
            // Transport errors may contain credentials or message contents.
            return { status: 'failed' };
        }
    };
}

export function fluxerReader(
    env: NodeJS.ProcessEnv,
    request: typeof fetch = fetch
): ReadCopy {
    const get = reader(env, request);
    return async (channel, id, signal) => {
        if (!validMessageId(channel) || !validMessageId(id))
            throw new Error('Invalid target');
        return get(Routes.channelMessage(channel, id), signal);
    };
}

// Match MessageManager.fetchMany in @fluxerjs/core 3.3.0. A list 404
// cannot establish that any particular message is missing.
export function fluxerPageReader(
    env: NodeJS.ProcessEnv,
    request: typeof fetch = fetch
) {
    const get = reader(env, request);
    return async (
        channel: string,
        before: string | null
    ): Promise<ReadResult> => {
        if (
            !validMessageId(channel) ||
            (before !== null && !validMessageId(before))
        )
            throw new Error('Invalid page');
        const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (before !== null) query.set('before', before);
        const result = await get(
            Routes.channelMessages(channel) + '?' + query,
            AbortSignal.timeout(REQUEST_MS)
        );
        return result.status === 'missing' ? { status: 'unavailable' } : result;
    };
}

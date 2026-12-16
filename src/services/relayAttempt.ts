import type { QueuedMessageModel } from '../db/models/QueuedMessageModel';
import { isFluxerApiBlockError } from '../utils/fluxerApiGuard';
import type { WebhookMessageData } from './WebhookService';

export function validMessageId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^[1-9][0-9]{0,19}$/.test(value) &&
        BigInt(value) < BigInt('18446744073709551616')
    );
}

export const MAX_ATTEMPTS = 20;
export type Direction = QueuedMessageModel['direction'];
export type ChannelCopy = {
    direction: Direction;
    sourceMessageId: string;
    channelLinkId: string;
    payload: WebhookMessageData;
};

// A timeout, malformed response or 5xx does not prove the POST failed.
// A 429 is a rejection. Fluxer REST 3.1 reports retryAfter in seconds.
export function disposition(error: unknown) {
    if (isFluxerApiBlockError(error)) return 'throttled';
    if (!error || typeof error !== 'object') return 'unknown';
    const e = error as { statusCode?: unknown; status?: unknown };
    const status = e.statusCode ?? e.status;
    if (status === 429) return 'throttled';
    if (
        typeof status === 'number' &&
        Number.isInteger(status) &&
        status >= 400 &&
        status < 500 &&
        status !== 408
    )
        return 'rejected';
    return 'unknown';
}

export function retryAt(
    error: unknown,
    attempt: number,
    now: number,
    random: number
) {
    const seconds = (error as { retryAfter?: unknown } | null)?.retryAfter;
    const server =
        typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
            ? Math.min(Math.ceil(seconds * 1000), 86_400_000)
            : 0;
    const backoff = Math.min(300_000, 30_000 * 2 ** Math.min(attempt, 4));
    return new Date(
        now + Math.max(server, backoff) + Math.floor(5000 * random)
    );
}

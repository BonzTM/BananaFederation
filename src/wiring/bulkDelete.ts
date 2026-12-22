import logger from '../core/logger/logger';
import { orderedChange, type CatchUpHooks } from '../modules/relay';
import { validMessageId } from '../modules/relay/relayAttempt';

// Discord Bulk Delete Messages accepts up to 100 IDs per request.
const MAX_DELETES = 100;
export type DeleteCandidates = (
    side: keyof CatchUpHooks,
    ids: string[]
) => Promise<Set<string>>;

async function candidates(
    side: keyof CatchUpHooks,
    ids: Set<string>,
    lookup: DeleteCandidates
) {
    try {
        return await lookup(side, [...ids]);
    } catch {
        logger.warn(
            '[relay] Bulk delete lookup failed, checking messages individually'
        );
        return ids;
    }
}

type BulkSource = ReadonlyMap<string, unknown> | readonly string[];

export async function bulkDelete(
    side: keyof CatchUpHooks,
    channelId: string,
    source: BulkSource,
    services: { catchUp?: CatchUpHooks; deleteCandidates: DeleteCandidates },
    remove: (id: string) => Promise<void>
) {
    const ids = bulkIds(side, source);
    if (!ids.size) return;
    // Wait for earlier creates before checking links. Hold the channel once
    // and isolate each failure without entering the same gate twice.
    await orderedChange(
        services.catchUp?.[side],
        channelId,
        { side, change: 'bulk delete' },
        logger,
        async () => {
            const matches = await candidates(
                side,
                ids,
                services.deleteCandidates
            );
            for (const id of ids) {
                if (matches.has(id))
                    await orderedChange(
                        undefined,
                        channelId,
                        { side, change: 'delete' },
                        logger,
                        () => remove(id)
                    );
            }
        }
    );
}

function bulkIds(side: keyof CatchUpHooks, source: BulkSource) {
    const ids = new Set<string>();
    const count = 'size' in source ? source.size : source.length;
    if (count > MAX_DELETES)
        logger.warn(
            `[relay] Ignored ${count - MAX_DELETES} excess IDs in ${side} bulk delete`
        );
    const iterator = 'size' in source ? source.keys() : source.values();
    for (let i = 0; i < MAX_DELETES; i++) {
        const next = iterator.next();
        if (next.done) break;
        if (validMessageId(next.value)) ids.add(next.value);
    }
    return ids;
}

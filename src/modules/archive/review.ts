import type { ModuleLogger } from '../../core/modules/isolation';
import type { KeyedQueue } from '../../core/util/keyedQueue';
import { describe } from './members';
import { completeMessage } from './parse';
import type {
    ArchiveReviewStore,
    ReviewedPage,
    ReviewRange,
} from './reviewStore';
import type { PostgresArchiveStore } from './store';
import type { ArchiveFileStore, ArchiveSource, ArchiveTarget } from './types';
import { PAGE_SIZE, toPage } from './walker';

const MAX_LOOKUPS = 5;
type Source = Pick<ArchiveSource, 'message' | 'page'>;

interface ReviewDeps {
    catalog: Pick<ArchiveReviewStore, 'due' | 'local' | 'defer'>;
    store: Pick<PostgresArchiveStore, 'commitReview'>;
    source: Source;
    files: Pick<ArchiveFileStore, 'remove'>;
    queue: KeyedQueue;
    logger: ModuleLogger;
    now: () => Date;
}

// Stop at the source page boundary. Even a short page can have a successor.
// A missing ID is only a reason to ask Discord for that exact message.
function candidates(r: ReviewRange, local: readonly string[], raw: unknown[]) {
    const page = toPage(raw, r.channelId, r.after);
    const end =
        page.lastId && BigInt(page.lastId) < BigInt(r.through)
            ? page.lastId
            : r.through;
    const remote = new Map(
        page.messages
            .filter((m) => BigInt(m.id) <= BigInt(end))
            .map((m) => [m.id, m])
    );
    const ids = [...new Set([...local, ...remote.keys()])]
        .filter((id) => BigInt(id) <= BigInt(end))
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
        .slice(0, PAGE_SIZE);
    return { ids, remote, end };
}

async function collect(
    source: Source,
    r: ReviewRange,
    local: readonly string[],
    signal: AbortSignal
) {
    signal.throwIfAborted();
    const raw = await source.page(r.channelId, r.after, PAGE_SIZE, signal);
    const { ids, remote, end } = candidates(r, local, raw);
    const page: ReviewedPage = { next: end, messages: [], removed: [] };
    let lookups = 0;
    for (const id of ids) {
        signal.throwIfAborted();
        const found = remote.get(id);
        if (!found && lookups >= MAX_LOOKUPS) break;
        const message =
            found ?? (await confirm(source, r.channelId, id, signal));
        if (!found) lookups++;
        if (message) page.messages.push(message);
        else page.removed.push(id);
        page.next = id;
    }
    return page;
}

async function confirm(
    source: Source,
    channelId: string,
    id: string,
    signal: AbortSignal
) {
    const raw = await source.message(channelId, id, signal);
    if (raw === null) return null;
    const message = completeMessage(raw);
    if (!message || message.id !== id || message.channel_id !== channelId)
        throw new Error('Invalid archive review message');
    return message;
}

function retryable(error: unknown) {
    const status = (error as { status?: unknown } | null)?.status;
    return (
        (error instanceof Error && error.name === 'TimeoutError') ||
        (typeof status === 'number' &&
            (status === 429 || (status >= 500 && status <= 599)))
    );
}

export class ArchiveReview {
    constructor(private readonly deps: ReviewDeps) {}

    async run(
        targets: readonly ArchiveTarget[],
        deadline: number,
        held: () => Promise<boolean>
    ) {
        const { catalog, now, queue, logger, files } = this.deps;
        const r = await catalog.due(targets, now());
        if (!r || now().getTime() >= deadline || !(await held())) return false;
        const signal = AbortSignal.timeout(
            Math.max(1, Math.min(20_000, deadline - now().getTime()))
        );
        const result = await queue
            .run(r.channelId, () => this.review(r, signal, held))
            .catch(async (error) => {
                if (await held())
                    await catalog.defer(r, now(), retryable(error));
                logger.warn(
                    `[archive] Historical check incomplete: ${describe(error)}`
                );
                return null;
            });
        if (!result) return false;
        for (const hash of result.hashes) await files.remove(hash);
        const done = result.next === r.through;
        logger.info(
            `[archive] Historical check: ${result.checked} visible, ${result.deleted} confirmed removals, complete=${done}`
        );
        return !done;
    }

    private async review(
        r: ReviewRange,
        signal: AbortSignal,
        held: () => Promise<boolean>
    ) {
        const { catalog, source, store, now } = this.deps;
        signal.throwIfAborted();
        if (!(await held())) return null;
        const page = await collect(source, r, await catalog.local(r), signal);
        if (!(await held())) return null;
        signal.throwIfAborted();
        const result = await store.commitReview(r, page, now());
        return { ...result, next: page.next, checked: page.messages.length };
    }
}

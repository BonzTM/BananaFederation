import type { KeyedQueue } from '../../core/util/keyedQueue';
import type { ModuleLogger } from '../../core/modules/isolation';
import { isNotFound } from '../../core/platforms/notFound';
import type { FileFetcher } from './fileFetch';
import { describe, pageAuthors, type MemberSnapshots } from './members';
import { filesOf, completeMessage } from './parse';
import type { MessageRow, PostgresArchiveStore } from './store';
import type {
    ArchiveFileStore,
    ArchiveSource,
    ChannelProgress,
    RawMessage,
} from './types';

/** Messages per page: Discord's maximum. */
export const PAGE_SIZE = 100;
/** Pages one walk reads at most before giving other channels a turn. */
const MAX_PAGES_PER_WALK = 50;

export interface WalkDeps {
    readonly queue: KeyedQueue;
    readonly store: Pick<
        PostgresArchiveStore,
        | 'saveMessages'
        | 'optedOut'
        | 'advance'
        | 'caughtUp'
        | 'setStatus'
        | 'failed'
    >;
    readonly source: Pick<ArchiveSource, 'page'>;
    readonly files: Pick<ArchiveFileStore, 'remove'>;
    readonly members: Pick<MemberSnapshots, 'refresh'>;
    readonly fetcher: Pick<FileFetcher, 'fetch'>;
    readonly logger: ModuleLogger;
    readonly now: () => Date;
}

export interface WalkResult {
    readonly messages: number;
    readonly files: number;
    /** True when the walk stopped for time with pages left. */
    readonly more: boolean;
}

/** A page read from Discord: the messages and where the next one starts. */
interface Page {
    readonly messages: RawMessage[];
    /** The newest ID after validating the full page. */
    readonly lastId: string | null;
}

interface SavedPage {
    kept: RawMessage[];
    hashes: string[];
    lastId: string;
    count: number;
}

const SNOWFLAKE = /^\d{1,25}$/;
const byId = (a: RawMessage, b: RawMessage) =>
    BigInt(a.id) < BigInt(b.id) ? -1 : 1;

/** The status of a Discord API error, when it has one. */
function statusOf(error: unknown): number | null {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === 'number' ? status : null;
}

/**
 * Walks a channel's messages oldest first, after where it last stopped.
 * Each page is stored before the walk moves past it, so a crash re-reads
 * at most one page, and storing is idempotent.
 *
 * A live walk follows a new message. It takes a short page as the end, and
 * its failures are only logged: counting them would let a brief outage in a
 * busy channel reach MAX_CHANNEL_FAILURES. The regular pass retries.
 */
export class ArchiveWalker {
    constructor(private readonly deps: WalkDeps) {}

    async walk(
        channel: ChannelProgress,
        deadline: number,
        live = false
    ): Promise<WalkResult> {
        let afterId = channel.afterId;
        let messages = 0;
        let files = 0;
        for (let n = 0; n < MAX_PAGES_PER_WALK; n++) {
            if (Date.now() >= deadline) return { messages, files, more: true };
            try {
                // A live edit or deletion must run after a page already in flight.
                // Release the channel before any member or file downloads.
                const saved = await this.deps.queue.run(channel.channelId, () =>
                    this.commitPage(channel, afterId, live)
                );
                if (!saved) return { messages, files, more: false };
                files += await this.finish(channel, saved, deadline);
                messages += saved.count;
                afterId = saved.lastId;
                if (live && saved.count < PAGE_SIZE) {
                    await this.deps.store.caughtUp(
                        channel.channelId,
                        this.deps.now()
                    );
                    return { messages, files, more: false };
                }
            } catch (error) {
                await this.recordFailure(channel, error, live);
                return { messages, files, more: false };
            }
        }
        return { messages, files, more: true };
    }

    /** One page, or null when the walk must stop (recorded). */
    private async read(
        channel: ChannelProgress,
        afterId: string,
        live: boolean
    ): Promise<Page | null> {
        try {
            const raw = await this.deps.source.page(
                channel.channelId,
                afterId,
                PAGE_SIZE
            );
            return toPage(raw, channel.channelId, afterId);
        } catch (error) {
            await this.stop(channel, error, live);
            return null;
        }
    }

    private async commitPage(
        channel: ChannelProgress,
        afterId: string,
        live: boolean
    ) {
        const { store, now } = this.deps;
        const page = await this.read(channel, afterId, live);
        if (!page) return null;
        if (page.lastId === null) {
            await store.caughtUp(channel.channelId, now());
            return null;
        }
        const authors = page.messages.map((m) => m.author.id);
        const out = await store.optedOut([...new Set(authors)]);
        const rows: MessageRow[] = page.messages.map((message) => ({
            message,
            redacted: out.has(message.author.id),
        }));
        const { kept, hashes } = await store.saveMessages(
            channel.guildId,
            rows,
            now()
        );
        return {
            kept,
            hashes,
            lastId: page.lastId,
            count: page.messages.length,
        };
    }

    private async finish(
        channel: ChannelProgress,
        saved: SavedPage,
        deadline: number
    ) {
        const { kept, hashes } = saved;
        for (const hash of hashes) await this.deps.files.remove(hash);
        await this.deps.members.refresh(channel.guildId, pageAuthors(kept));
        const refs = kept.flatMap(filesOf);
        // Unstarted downloads remain pending for the retry pass.
        let stored = 0;
        for (const ref of refs) {
            if (Date.now() >= deadline) break;
            if ((await this.deps.fetcher.fetch(ref)) === 'stored') stored++;
        }
        await this.deps.store.advance(
            channel.channelId,
            saved.lastId,
            saved.count,
            this.deps.now()
        );
        return stored;
    }

    /** Records why a walk stopped: no access, or a failure to retry. */
    private async stop(
        channel: ChannelProgress,
        error: unknown,
        live: boolean
    ) {
        const { store, now } = this.deps;
        const status = statusOf(error);
        if (status === 403 || isNotFound(error)) {
            await store.setStatus(channel.channelId, 'forbidden', now());
            this.deps.logger.info(
                `[archive] ${channel.kind} ${channel.channelId} skipped: Discord answered ${status ?? 404}`
            );
            return;
        }
        await this.recordFailure(channel, error, live);
    }

    private async recordFailure(
        channel: ChannelProgress,
        error: unknown,
        live: boolean
    ) {
        if (!live)
            await this.deps.store.failed(
                channel.channelId,
                describe(error),
                this.deps.now()
            );
        this.deps.logger.warn(
            `[archive] Walk of ${channel.kind} ${channel.channelId} failed: ${describe(error)}`
        );
    }
}

// A cursor certifies every row in this page. Never skip a malformed row.
export function toPage(
    raw: readonly unknown[],
    channelId: string,
    afterId: string
): Page {
    if (
        !Array.isArray(raw) ||
        raw.length > PAGE_SIZE ||
        !SNOWFLAKE.test(afterId)
    )
        throw new Error('Invalid archive page');
    const messages: RawMessage[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        const message = completeMessage(item);
        if (
            !message ||
            message.channel_id !== channelId ||
            BigInt(message.id) <= BigInt(afterId) ||
            seen.has(message.id)
        )
            throw new Error('Invalid archive message or cursor');
        seen.add(message.id);
        messages.push(message);
    }
    messages.sort(byId);
    return { messages, lastId: messages[messages.length - 1]?.id ?? null };
}

import type { SnapshotSide } from '../../core/db/schema';
import {
    UnrecordedWriteError,
    type ModuleLogger,
} from '../../core/modules/isolation';
import { KeyedQueue } from '../../core/util/keyedQueue';
import type { ChannelLinker, LinkedChannel } from '../relay';
import {
    MemoryParkedMessages,
    type ParkedMessage,
    type ParkedMessageStore,
} from './parkedMessages';
import type { ThreadRelayStore } from './store';
import {
    FreshThreadReservationError,
    type ThreadRecovery,
} from './threadRecovery';
import type { ThreadMirror } from './threadMirror';

export { MAX_PARKED_MESSAGES } from './parkedMessages';

/**
 * Relays messages posted inside synced threads and forum posts. The relay's
 * relay handles only messages posted directly in a bridged text channel,
 * so this covers the rest: create, edit and delete, in both directions.
 *
 * Park live replies when a send fails, the thread is missing or its
 * history is still being copied. New replies wait behind parked replies
 * in the same thread. Send the oldest first and stop at the first reply
 * that must still wait. Parked
 * threads are retried every {@link PARKED_POLL_MS} and after each sync
 * cycle. Work for one thread runs one task at a time.
 *
 * It is routing only. The platform work is behind {@link ThreadRelayPorts}.
 */

/** What the relay needs to know about a message, on either platform. */
export interface ThreadMessageEvent {
    readonly id: string;
    /** The channel the message is in. For a relayed message, a thread. */
    readonly channelId: string;
    /** The thread's parent channel, or null when this is not a thread. */
    readonly parentId: string | null;
    /** Set when a webhook posted the message. */
    readonly webhookId: string | null;
}

/** The platform side of the relay. `raw` is the platform's own message. */
export interface ThreadRelayPorts {
    /** Posts a copy in the thread on side `to`. Returns the new message ID. */
    send(
        to: SnapshotSide,
        link: LinkedChannel,
        threadId: string,
        raw: unknown
    ): Promise<string>;
    edit(
        to: SnapshotSide,
        link: LinkedChannel,
        threadId: string,
        messageId: string,
        raw: unknown
    ): Promise<void>;
    remove(
        to: SnapshotSide,
        link: LinkedChannel,
        threadId: string,
        messageId: string
    ): Promise<void>;
    /** A message on `side` as `raw`, or null when it is gone. */
    fetch(
        side: SnapshotSide,
        threadId: string,
        messageId: string
    ): Promise<unknown | null>;
}

export interface ThreadRelayDeps {
    readonly store: ThreadRelayStore;
    readonly delivery: Pick<ThreadRecovery, 'deliver'>;
    readonly links: ChannelLinker;
    readonly ports: ThreadRelayPorts;
    /** False while add-ons are read-only (guards 10 and 15). */
    readonly active: () => boolean;
    /**
     * True while a Fluxer thread's history is being copied. New Discord
     * replies wait, so they land below the history.
     */
    readonly importing?: (fluxerThreadId: string) => Promise<boolean>;
    /**
     * True for a Fluxer thread that holds a channel's imported history
     * (archive-thread mode). Its posts are the import's, never relayed.
     */
    readonly isArchiveThread?: (fluxerThreadId: string) => Promise<boolean>;
    /**
     * Creates the Discord copy of a thread started on Fluxer (see
     * src/modules/threads/threadMirror.ts). Without it, such a thread's replies wait and expire.
     */
    readonly mirror?: ThreadMirror['mirror'];
    /** Where parked replies are kept; in memory when unset. */
    readonly parked?: ParkedMessageStore;
    /**
     * True for a link whose channel is excluded (BF_ADDONS_EXCLUDE_CHANNELS):
     * the channel or its category is listed. Its threads are never relayed
     * or copied, even when the link remains.
     */
    readonly excluded?: (link: LinkedChannel) => Promise<boolean>;
    readonly now: () => Date;
    readonly logger: ModuleLogger;
}

/** Long enough for the history of a busy post to be copied first. */
export const PARKED_TTL_MS = 6 * 60 * 60_000;
/** How often parked threads are retried. */
export const PARKED_POLL_MS = 15_000;
/** Upper bound on threads retried in one pass. */
export const MAX_THREADS_PER_FLUSH = 50;
/** Upper bound on one thread's replies sent in one pass. */
export const MAX_SENDS_PER_THREAD = 100;
/** A parked reply whose send fails this often is dropped. */
export const MAX_PARKED_FAILURES = 3;
/** Upper bound on live messages held while catch-up runs. */
export const MAX_HELD_MESSAGES = 1_000;

type Outcome = 'relayed' | 'unmapped' | 'ignored';

interface HeldMessage {
    readonly from: SnapshotSide;
    readonly event: ThreadMessageEvent;
    readonly raw: unknown;
}

const other = (side: SnapshotSide): SnapshotSide =>
    side === 'discord' ? 'fluxer' : 'discord';

const threadKey = (from: SnapshotSide, threadId: string) =>
    `${from}:${threadId}`;

export class ThreadRelay {
    private readonly parked: ParkedMessageStore;
    private readonly queue = new KeyedQueue();
    private timer: NodeJS.Timeout | null = null;
    private flushing: Promise<void> | null = null;
    /** Relay work in flight, so stopping can wait for it. */
    private readonly running = new Set<Promise<void>>();
    private stopped = false;
    /** Live messages held while catch-up runs; null when not holding. */
    private held: HeldMessage[] | null = null;
    // A fetched page may predate a live edit or deletion.
    private readonly changes = new Map<string, HeldMessage | null>();
    private changesOverflow = false;

    constructor(private readonly deps: ThreadRelayDeps) {
        this.parked = deps.parked ?? new MemoryParkedMessages();
    }

    private linkFor(from: SnapshotSide, parentId: string) {
        return from === 'discord'
            ? this.deps.links.byDiscordChannel(parentId)
            : this.deps.links.byFluxerChannel(parentId);
    }

    /** True for a message the relay itself posted through its webhook. */
    private isOwn(
        from: SnapshotSide,
        event: ThreadMessageEvent,
        link: LinkedChannel
    ) {
        const own =
            from === 'discord' ? link.discordWebhook.id : link.fluxerWebhook.id;
        return event.webhookId !== null && event.webhookId === own;
    }

    /** The link of a message the relay copies, or null for one it skips. */
    private async relayable(from: SnapshotSide, event: ThreadMessageEvent) {
        if (!event.parentId) return null;
        if (
            from === 'fluxer' &&
            (await this.deps.isArchiveThread?.(event.channelId))
        ) {
            return null;
        }
        const link = await this.linkFor(from, event.parentId);
        if (!link || this.isOwn(from, event, link)) return null;
        return (await this.isExcluded(link)) ? null : link;
    }

    private async isExcluded(link: LinkedChannel): Promise<boolean> {
        return (await this.deps.excluded?.(link)) === true;
    }

    /** The link of a thread's parent, unless its channel is excluded. */
    private async includedLink(from: SnapshotSide, parentId: string) {
        const link = await this.linkFor(from, parentId);
        return link && !(await this.isExcluded(link)) ? link : null;
    }

    /**
     * Runs one piece of relay work and tracks it until it settles, so
     * {@link stop} can wait for it. Nothing new starts once stopped.
     */
    private track(work: () => Promise<void>): Promise<void> {
        if (this.stopped) return Promise.resolve();
        const task = work();
        const settled = task.then(
            () => undefined,
            () => undefined
        );
        this.running.add(settled);
        void settled.then(() => this.running.delete(settled));
        return task;
    }

    /**
     * Runs relay work so a failure is logged and never escapes. Only an
     * unrecorded structure write escapes, so the boundary stops add-ons.
     */
    private async guarded(what: string, work: () => Promise<void>) {
        try {
            await work();
        } catch (error) {
            if (error instanceof UnrecordedWriteError) throw error;
            const detail =
                error instanceof FreshThreadReservationError
                    ? `: ${error.message}`
                    : '';
            this.deps.logger.warn(
                `[guild-sync] Thread relay ${what} failed${detail}`
            );
        }
    }

    /** The pair of the message's thread, mirroring a Fluxer thread first. */
    private async pairFor(
        from: SnapshotSide,
        link: LinkedChannel,
        event: ThreadMessageEvent,
        raw: unknown
    ) {
        const pair = await this.deps.store.findThreadPair(
            from,
            event.channelId
        );
        if (pair || from !== 'fluxer' || !this.deps.mirror) return { pair };
        const mirrored = await this.deps.mirror(link, event, raw);
        if (mirrored === 'skip') return { pair: null, skipped: true };
        return {
            pair: mirrored?.pair ?? null,
            starterCopied: mirrored?.starterCopied === true,
        };
    }

    /**
     * True when a copy of the message exists. Catch-up and the live
     * listener can both see one message; the thread's queue runs them one
     * after the other, so the second finds the first's copy.
     */
    private async copied(from: SnapshotSide, messageId: string) {
        return (
            (await this.deps.store.findThreadMessage(from, messageId)) !== null
        );
    }

    /** Sends a copy of a new message, or says why it must wait. */
    private async relay(
        from: SnapshotSide,
        link: LinkedChannel,
        event: ThreadMessageEvent,
        raw: unknown
    ): Promise<Outcome> {
        if (await this.copied(from, event.id)) return 'ignored';
        const { pair, starterCopied, skipped } = await this.pairFor(
            from,
            link,
            event,
            raw
        );
        if (starterCopied) return 'relayed';
        if (skipped) return 'ignored';
        if (!pair) return 'unmapped';
        // History copies Discord to Fluxer only, so only Discord replies
        // wait for it. A Fluxer reply is never in the history it copies.
        if (from === 'discord' && (await this.deps.importing?.(pair.fluxerId)))
            return 'unmapped';
        const to = other(from);
        const threadId = to === 'fluxer' ? pair.fluxerId : pair.discordId;
        if (pair.guildLinkId !== link.guildLinkId)
            throw new Error('Thread link changed');
        await this.deps.delivery.deliver({
            from,
            pair,
            sourceId: event.id,
            now: this.deps.now(),
            send: async () => {
                if (!this.deps.active() || this.stopped)
                    throw new Error('Thread relay inactive');
                return this.deps.ports.send(to, link, threadId, raw);
            },
        });
        return 'relayed';
    }

    private async park(from: SnapshotSide, event: ThreadMessageEvent) {
        // A forum post's first message has the post's own ID. The sync
        // posts it when it creates the post, so it is never parked.
        if (event.id === event.channelId || !event.parentId) return;
        await this.parked.park({
            from,
            messageId: event.id,
            threadId: event.channelId,
            parentId: event.parentId,
            webhookId: event.webhookId,
            parkedAt: this.deps.now().getTime(),
        });
    }

    /**
     * Holds new live messages until {@link releaseHeld}, so catch-up can
     * copy what was missed first and order is kept. Past
     * {@link MAX_HELD_MESSAGES}, new ones are relayed at once.
     */
    holdNew(): void {
        this.held ??= [];
    }

    private rememberChange(
        from: SnapshotSide,
        id: string,
        value: HeldMessage | null
    ) {
        if (!this.held) return;
        const key = threadKey(from, id);
        if (this.changes.get(key) === null) return;
        if (this.changes.size >= MAX_HELD_MESSAGES && !this.changes.has(key)) {
            this.changesOverflow = true;
            return;
        }
        this.changes.set(key, value);
    }

    /** Relays the held live messages in arrival order and stops holding. */
    async releaseHeld(): Promise<void> {
        let rest: HeldMessage[];
        try {
            for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
                const message = this.held?.shift();
                if (!message) break;
                await this.createdNow(message.from, message.event, message.raw);
            }
            rest = this.held ?? [];
        } finally {
            this.held = null;
            this.changes.clear();
            this.changesOverflow = false;
        }
        await Promise.all(
            rest.map((m) => this.createdNow(m.from, m.event, m.raw))
        );
    }

    async created(
        from: SnapshotSide,
        event: ThreadMessageEvent,
        raw: unknown
    ): Promise<void> {
        if (this.held && this.held.length < MAX_HELD_MESSAGES) {
            this.held.push({ from, event, raw });
            return;
        }
        await this.createdNow(from, event, raw);
    }

    /** Relays a message catch-up found. Never held; a copied one is skipped. */
    async caughtUp(
        from: SnapshotSide,
        event: ThreadMessageEvent,
        raw: unknown
    ): Promise<void> {
        if (this.stopped || !this.deps.active())
            throw new Error('Thread relay inactive');
        await this.queued(threadKey(from, event.channelId), async () => {
            if (!this.deps.active() || this.stopped)
                throw new Error('Thread relay inactive');
            if (this.changesOverflow)
                throw new Error('Thread change limit reached');
            const change = this.changes.get(threadKey(from, event.id));
            if (change === null) return;
            const result = await this.route(
                from,
                change?.event ?? event,
                change?.raw ?? raw,
                'catch-up'
            );
            if (result === 'unmapped') throw new Error('Thread reply pending');
        });
    }

    private async createdNow(
        from: SnapshotSide,
        event: ThreadMessageEvent,
        raw: unknown
    ) {
        if (!this.deps.active()) return;
        await this.queued(threadKey(from, event.channelId), () =>
            this.guarded('send', async () => {
                await this.route(from, event, raw, 'live');
            })
        );
    }

    private async route(
        from: SnapshotSide,
        event: ThreadMessageEvent,
        raw: unknown,
        source: 'live' | 'catch-up'
    ): Promise<Outcome> {
        const link = await this.relayable(from, event);
        if (!link) return 'ignored';
        if (await this.parked.waiting(from, event.channelId)) {
            await this.park(from, event);
            await this.drain(from, event.channelId);
            return (await this.copied(from, event.id)) ? 'relayed' : 'unmapped';
        }
        let result: Outcome;
        try {
            result = await this.relay(from, link, event, raw);
        } catch (error) {
            if (source === 'live' && !(error instanceof UnrecordedWriteError))
                await this.park(from, event);
            throw error;
        }
        if (result === 'unmapped') await this.park(from, event);
        return result;
    }

    /**
     * Retries parked threads. Called after each sync cycle, which creates
     * threads, and every {@link PARKED_POLL_MS} while flushing is on.
     */
    async flush(): Promise<void> {
        if (!this.deps.active()) return;
        await this.guarded('send', async () => {
            const cutoff = this.deps.now().getTime() - PARKED_TTL_MS;
            await this.parked.expire(cutoff);
            const threads = await this.parked.threads(MAX_THREADS_PER_FLUSH);
            for (const { from, threadId } of threads) {
                await this.queued(threadKey(from, threadId), () =>
                    this.guarded('send', () => this.drain(from, threadId))
                );
            }
        });
    }

    /** Sends a thread's parked replies in order, up to the first that waits. */
    private async drain(from: SnapshotSide, threadId: string): Promise<void> {
        const cutoff = this.deps.now().getTime() - PARKED_TTL_MS;
        const waiting = await this.parked.list(
            from,
            threadId,
            MAX_SENDS_PER_THREAD
        );
        for (const parked of waiting) {
            const done = parked.parkedAt < cutoff || (await this.retry(parked));
            if (!done) return;
            await this.parked.remove(from, parked.messageId);
        }
    }

    /** True when a parked reply is settled: sent, covered or gone. */
    private async retry(parked: ParkedMessage): Promise<boolean> {
        try {
            return await this.resend(parked);
        } catch (error) {
            if (error instanceof UnrecordedWriteError) throw error;
            if (error instanceof FreshThreadReservationError) {
                this.deps.logger.warn(
                    `[guild-sync] ${parked.messageId}: ${error.message}`
                );
                return false;
            }
            const failures = await this.parked.failed(
                parked.from,
                parked.messageId
            );
            this.deps.logger.warn(
                `[guild-sync] Thread relay send of held ${parked.messageId} failed (${failures}/${MAX_PARKED_FAILURES})`
            );
            // Keep the order; give up on a reply that keeps failing.
            return failures >= MAX_PARKED_FAILURES;
        }
    }

    private async resend(parked: ParkedMessage): Promise<boolean> {
        if (await this.coveredByHistory(parked)) return true;
        // Sent before but still held: dropping it from the list failed.
        if (await this.copied(parked.from, parked.messageId)) return true;
        const event: ThreadMessageEvent = {
            id: parked.messageId,
            channelId: parked.threadId,
            parentId: parked.parentId,
            webhookId: parked.webhookId,
        };
        const link = await this.relayable(parked.from, event);
        if (!link) return true;
        const raw = await this.deps.ports.fetch(
            parked.from,
            parked.threadId,
            parked.messageId
        );
        // Deleted while it waited: there is nothing to copy.
        if (raw === null) return true;
        return (await this.relay(parked.from, link, event, raw)) !== 'unmapped';
    }

    /** A held Discord reply that the history import copied already. */
    private async coveredByHistory(parked: ParkedMessage): Promise<boolean> {
        if (parked.from !== 'discord') return false;
        const { threadId, messageId } = parked;
        return (
            (await this.deps.store.historyCovers?.(threadId, messageId)) ??
            false
        );
    }

    /** Retries parked threads every {@link PARKED_POLL_MS} until stopped. */
    /**
     * `run` runs each pass, such as inside the isolation boundary; without
     * it, a pass's escaping error is logged.
     */
    startFlushing(run?: (pass: () => Promise<void>) => void): void {
        if (this.timer) return;
        const pass = () => this.pollOnce();
        const tick =
            run ??
            ((work: () => Promise<void>) => {
                work().catch((error: unknown) =>
                    this.deps.logger.error(
                        '[guild-sync] Thread relay flush failed:',
                        error
                    )
                );
            });
        this.timer = setInterval(() => tick(pass), PARKED_POLL_MS);
    }

    /** One timed pass; skipped while the previous one runs. */
    private async pollOnce(): Promise<void> {
        if (this.flushing) return;
        this.flushing = this.flush();
        try {
            await this.flushing;
        } finally {
            this.flushing = null;
        }
    }

    stopFlushing(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Runs work in a thread's queue, tracked for {@link stop}. */
    private queued(key: string, work: () => Promise<void>): Promise<void> {
        return this.track(() => this.queue.run(key, work));
    }

    /**
     * Stops taking work and waits up to `timeoutMs` for work in flight, so
     * a send is not cut off between posting a copy and recording it.
     * Returns false when work was still running at the deadline.
     */
    async stop(timeoutMs: number): Promise<boolean> {
        this.stopped = true;
        this.stopFlushing();
        if (this.running.size === 0) return true;
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
        });
        const idle = Promise.all([...this.running]).then(() => true);
        try {
            return await Promise.race([idle, deadline]);
        } finally {
            clearTimeout(timer);
        }
    }

    async edited(
        from: SnapshotSide,
        event: ThreadMessageEvent,
        raw: unknown
    ): Promise<void> {
        // A webhook edit is the relay's own write on this side.
        if (!this.deps.active() || event.webhookId || !event.parentId) return;
        const parentId = event.parentId;
        this.rememberChange(from, event.id, { from, event, raw });
        const held =
            this.held?.findIndex(
                (m) => m.from === from && m.event.id === event.id
            ) ?? -1;
        if (this.held && held >= 0) this.held[held] = { from, event, raw };
        await this.queued(threadKey(from, event.channelId), () =>
            this.guarded('edit', () =>
                this.editCopy(from, event.id, parentId, raw)
            )
        );
    }

    private async editCopy(
        from: SnapshotSide,
        messageId: string,
        parentId: string,
        raw: unknown
    ): Promise<void> {
        const copy = await this.deps.store.findThreadMessage(from, messageId);
        const link = copy ? await this.includedLink(from, parentId) : null;
        if (!copy || !link) return;
        const to = other(from);
        await this.deps.ports.edit(
            to,
            link,
            to === 'fluxer' ? copy.fluxerThreadId : copy.discordThreadId,
            to === 'fluxer' ? copy.fluxerMessageId : copy.discordMessageId,
            raw
        );
    }

    /**
     * `parentId` is the parent channel of the thread the message was in,
     * `threadId` the thread. A parked copy of the message is dropped, so a
     * reply deleted while it waited is never posted.
     */
    async deleted(
        from: SnapshotSide,
        messageId: string,
        parentId: string | null,
        threadId?: string
    ): Promise<void> {
        if (!this.deps.active() || !parentId) return;
        this.rememberChange(from, messageId, null);
        if (this.held)
            this.held = this.held.filter(
                (m) => m.from !== from || m.event.id !== messageId
            );
        const work = () =>
            this.guarded('delete', () =>
                this.removeCopy(from, messageId, parentId)
            );
        if (!threadId) return this.track(work);
        await this.queued(threadKey(from, threadId), work);
    }

    private async removeCopy(
        from: SnapshotSide,
        messageId: string,
        parentId: string
    ): Promise<void> {
        const { store, ports } = this.deps;
        if (await this.parked.remove(from, messageId)) return;
        const copy = await store.findThreadMessage(from, messageId);
        const link = copy ? await this.includedLink(from, parentId) : null;
        if (!copy || !link) return;
        const to = other(from);
        await ports.remove(
            to,
            link,
            to === 'fluxer' ? copy.fluxerThreadId : copy.discordThreadId,
            to === 'fluxer' ? copy.fluxerMessageId : copy.discordMessageId
        );
        await store.deleteThreadMessage(from, messageId);
    }
}

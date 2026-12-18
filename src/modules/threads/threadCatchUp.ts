import type { SnapshotSide } from '../../core/db/schema';
import { withTimeout } from '../../core/modules/host';
import {
    FreshThreadReservationError,
    type ThreadRecovery,
} from './threadRecovery';
import { validMessageId } from '../relay';
import {
    UnrecordedWriteError,
    type ModuleLogger,
} from '../../core/modules/isolation';
import type { CatchUpConfig } from '../../core/config/catchUp';
import { laterId, newestId, snowflakeBefore } from '../relay';
import type { ThreadRelayStore } from './store';
import type { ThreadMessageEvent } from './threadRelay';

/**
 * Thread catch-up: once the thread relay listens, copies the thread and
 * forum post messages it missed while BananaFederation was down, through the live
 * thread relay (docs/design/relay-catch-up.md). Only active threads are
 * read: a message posted in an archived thread unarchives it.
 */

/** An active thread on one side, as the platform lists it. */
export interface CatchUpThread {
    readonly id: string;
    readonly parentId: string;
    /** The thread's guild on its platform. */
    readonly guildId: string;
    /** The newest message, when the platform says; null when unknown. */
    readonly lastMessageId: string | null;
}

/** A message the relay copies, already through the live skip rules. */
export interface FoundMessage {
    readonly event: ThreadMessageEvent;
    readonly raw: unknown;
}

/** Where catch-up reads one side's threads (src/modules/threads/threadCatchUpSources.ts). */
export interface ThreadPage {
    readonly ids: readonly string[];
    readonly found: readonly FoundMessage[];
}

export interface ThreadCatchUpSource {
    readonly side: SnapshotSide;
    /** The active threads of the linked guilds, at most `limit`. */
    activeThreads(limit: number): Promise<CatchUpThread[]>;
    /** At most `limit` messages after `afterId` that the relay copies. */
    messagesAfter(
        thread: CatchUpThread,
        afterId: string,
        limit: number
    ): Promise<ThreadPage>;
}

export interface ThreadCatchUpLimits {
    /** Upper bound on the threads read per side. */
    readonly maxThreads: number;
    /** Bound on one list request. */
    readonly fetchTimeoutMs: number;
    /** The run stops starting new work after this long. */
    readonly budgetMs: number;
    /** Wait after each relayed message, for the webhook rate limits. */
    readonly sendIntervalMs: number;
}

export type ThreadCatchUpStore = Pick<
    ThreadRelayStore,
    'findThreadPair' | 'findThreadMessage' | 'historyCovers'
>;

export interface ThreadCatchUpDeps {
    readonly config: CatchUpConfig;
    readonly limits: ThreadCatchUpLimits;
    readonly sources: readonly ThreadCatchUpSource[];
    readonly store: ThreadCatchUpStore;
    /** The live relay's entry for found messages (ThreadRelay.caughtUp). */
    readonly relay: (
        from: SnapshotSide,
        event: ThreadMessageEvent,
        raw: unknown
    ) => Promise<void>;
    readonly recovery: Pick<ThreadRecovery, 'cursor' | 'advance'>;
    readonly active: () => boolean;
    readonly now: () => number;
    readonly sleep: (ms: number) => Promise<void>;
    readonly logger: ModuleLogger;
}

export interface ThreadCatchUpSummary {
    threads: number;
    relayed: number;
    skipped: number;
    failed: number;
    unreadSides: number;
    /** Threads with incomplete work. */
    unfinished: number;
}

function recoveryFailure(error: unknown): string {
    if (error instanceof UnrecordedWriteError) throw error;
    if (error instanceof FreshThreadReservationError) return error.message;
    if (error instanceof Error && error.message === 'Missing Access')
        return 'Missing Access';
    return 'Recovery operation failed';
}

/** Oldest first, by snowflake. */
export function oldestFirst(messages: readonly FoundMessage[]): FoundMessage[] {
    return [...messages].sort((a, b) => {
        if (a.event.id === b.event.id) return 0;
        return laterId(a.event.id, b.event.id) ? 1 : -1;
    });
}

export class ThreadCatchUp {
    constructor(private readonly deps: ThreadCatchUpDeps) {}

    /** Only an unrecorded structural write escapes to the isolation boundary. */
    async run(): Promise<ThreadCatchUpSummary> {
        const summary: ThreadCatchUpSummary = {
            threads: 0,
            relayed: 0,
            skipped: 0,
            failed: 0,
            unfinished: 0,
            unreadSides: 0,
        };
        const deadline = this.deps.now() + this.deps.limits.budgetMs;
        for (const source of this.deps.sources) {
            if (!this.deps.active() || this.deps.now() >= deadline) {
                summary.unreadSides++;
                continue;
            }
            try {
                await this.runSide(source, summary, deadline);
            } catch (error) {
                summary.failed++;
                this.deps.logger.warn(
                    `[catch-up] ${source.side} threads: ${recoveryFailure(error)}`
                );
            }
        }
        return summary;
    }

    private async runSide(
        source: ThreadCatchUpSource,
        summary: ThreadCatchUpSummary,
        deadline: number
    ): Promise<void> {
        const { limits } = this.deps;
        const threads = await withTimeout(
            source.activeThreads(limits.maxThreads + 1),
            limits.fetchTimeoutMs,
            `[catch-up] ${source.side} active threads`
        );
        if (threads.length > limits.maxThreads) summary.unfinished++;
        for (const [index, thread] of threads
            .slice(0, limits.maxThreads)
            .entries()) {
            if (!this.deps.active() || this.deps.now() >= deadline) {
                summary.unfinished +=
                    Math.min(limits.maxThreads, threads.length) - index;
                return;
            }
            try {
                await this.runThread(source, thread, summary, deadline);
            } catch (error) {
                summary.failed += 1;
                this.deps.logger.warn(
                    `[catch-up] ${source.side} thread ${thread.id}: ${recoveryFailure(error)}`
                );
            }
        }
    }

    private async runThread(
        source: ThreadCatchUpSource,
        thread: CatchUpThread,
        summary: ThreadCatchUpSummary,
        deadline: number
    ): Promise<void> {
        const { recovery, config, limits } = this.deps;
        const scan = await recovery.cursor(source.side, thread.id);
        let afterId = newestId([
            scan?.afterId ?? null,
            snowflakeBefore(this.deps.now() - config.maxAgeMs),
        ]);
        if (
            thread.lastMessageId !== null &&
            !validMessageId(thread.lastMessageId)
        )
            throw new Error('Invalid thread head');
        if (thread.lastMessageId && !laterId(thread.lastMessageId, afterId))
            return;
        let counted = false;
        for (let page = 0; page < 10; page++) {
            if (!this.deps.active() || this.deps.now() >= deadline) break;
            const { ids, found } = await withTimeout(
                source.messagesAfter(thread, afterId, config.maxMessages),
                limits.fetchTimeoutMs,
                `[catch-up] ${source.side} thread ${thread.id} message list`
            );
            validatePage({ ids, found }, thread, afterId, config.maxMessages);
            const failures = summary.failed;
            if (found.length > 0) {
                if (!counted) summary.threads++;
                counted = true;
                if (
                    !(await this.copyPage(
                        source.side,
                        thread.id,
                        found,
                        summary,
                        deadline
                    ))
                )
                    break;
            }
            if (summary.failed !== failures || !this.deps.active()) break;
            if (!ids.length) return;
            afterId = newestId(ids);
            if (scan) await recovery.advance(scan, afterId);
            if (ids.length < config.maxMessages) return;
            if (thread.lastMessageId === afterId) return;
        }
        summary.unfinished++;
    }

    private async copyPage(
        side: SnapshotSide,
        threadId: string,
        found: readonly FoundMessage[],
        summary: ThreadCatchUpSummary,
        deadline: number
    ) {
        const paired = await this.deps.store.findThreadPair(side, threadId);
        for (const message of oldestFirst(found)) {
            if (!this.deps.active() || this.deps.now() >= deadline)
                return false;
            await this.copyOne(side, message, paired !== null, summary);
        }
        return true;
    }

    /**
     * True for a message catch-up leaves alone. A post's starter has the
     * post's ID: guild-sync posts a Discord one with the post, and a paired
     * Fluxer one was mirrored with its post. An unpaired Fluxer starter
     * goes through, so the relay mirrors its post (src/modules/threads/threadMirror.ts).
     */
    private async skip(
        side: SnapshotSide,
        event: ThreadMessageEvent,
        paired: boolean
    ): Promise<boolean> {
        const { store } = this.deps;
        if (event.id === event.channelId && (side === 'discord' || paired))
            return true;
        if (await store.findThreadMessage(side, event.id)) return true;
        if (side !== 'discord') return false;
        return (
            (await store.historyCovers?.(event.channelId, event.id)) === true
        );
    }

    private async copyOne(
        side: SnapshotSide,
        message: FoundMessage,
        paired: boolean,
        summary: ThreadCatchUpSummary
    ): Promise<void> {
        try {
            if (await this.skip(side, message.event, paired)) {
                summary.skipped += 1;
                return;
            }
            await this.deps.relay(side, message.event, message.raw);
            summary.relayed += 1;
        } catch (error) {
            summary.failed += 1;
            this.deps.logger.warn(
                `[catch-up] ${side} thread message ${message.event.id}: ${recoveryFailure(error)}`
            );
        }
        await this.deps.sleep(this.deps.limits.sendIntervalMs);
    }
}

function validatePage(
    { ids, found }: ThreadPage,
    thread: CatchUpThread,
    afterId: string,
    limit: number
) {
    if (
        ids.length > limit ||
        found.length > ids.length ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !validMessageId(id) || !laterId(id, afterId)) ||
        new Set(found.map((m) => m.event.id)).size !== found.length ||
        found.some(
            ({ event }) =>
                event.channelId !== thread.id ||
                event.parentId !== thread.parentId ||
                !ids.includes(event.id)
        )
    )
        throw new Error('Invalid thread page');
}

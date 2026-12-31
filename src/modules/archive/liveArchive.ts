import { Events, type Client as DiscordClient, type Message } from 'discord.js';
import type { LinkedGuild } from '../../core/mapping/guildLink';
import type { ModuleLogger } from '../../core/modules/isolation';
import type { KeyedQueue } from '../../core/util/keyedQueue';
import { inArchiveScope } from './events';
import { describe } from './members';
import type { PostgresArchiveStore } from './store';
import type { ArchiveTarget, ChannelProgress } from './types';
import type { ArchiveWalker } from './walker';

/** Messages this close together in one channel share a check. */
export const LIVE_GROUP_MS = 5_000;
/** Channels checked at the same time at most. */
export const MAX_LIVE_WALKS = 3;
/** Channels waiting at most. The regular pass covers any beyond this. */
export const MAX_LIVE_WAITING = 1_000;
/** A live check starts no new page or file after this long. */
const LIVE_WALK_MS = 30_000;

type Walk = (target: ArchiveTarget) => Promise<void>;
type Wrap = <A extends unknown[]>(
    task: string,
    fn: (...args: A) => Promise<void> | void
) => (...args: A) => void;

/**
 * Groups new-message notices per channel and runs a bounded number of
 * checks. A lost or dropped notice only waits for the regular pass.
 */
export class LiveArchive {
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private readonly ready = new Map<string, ArchiveTarget>();
    private readonly active = new Map<string, Promise<void>>();
    private stopped = false;

    constructor(
        private readonly walk: Walk,
        private readonly logger: ModuleLogger
    ) {}

    /** The first notice starts the wait, so a busy channel is not put off. */
    notice(target: ArchiveTarget): void {
        const id = target.channelId;
        if (this.stopped || this.timers.has(id) || this.ready.has(id)) return;
        if (this.timers.size + this.ready.size >= MAX_LIVE_WAITING) return;
        const timer = setTimeout(() => {
            this.timers.delete(id);
            this.ready.set(id, target);
            this.fill();
        }, LIVE_GROUP_MS);
        this.timers.set(id, timer);
    }

    /** Drops waiting checks and waits for the running ones. */
    async stop(): Promise<void> {
        this.stopped = true;
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        this.ready.clear();
        await Promise.all(this.active.values());
    }

    private fill(): void {
        for (const [id, target] of this.ready) {
            if (this.active.size >= MAX_LIVE_WALKS) return;
            if (this.active.has(id)) continue;
            this.ready.delete(id);
            this.active.set(id, this.run(target));
        }
    }

    private async run(target: ArchiveTarget): Promise<void> {
        try {
            await this.walk(target);
        } catch (error) {
            this.logger.warn(
                `[archive] Live check of ${target.kind} ${target.channelId}: ${describe(error)}`
            );
        } finally {
            this.active.delete(target.channelId);
            this.fill();
        }
    }
}

export interface LiveWalkDeps {
    readonly store: Pick<PostgresArchiveStore, 'ensureChannels' | 'channels'>;
    readonly walker: Pick<ArchiveWalker, 'walk'>;
    /** Shared with the regular pass: one walk per channel at a time. */
    readonly walks: KeyedQueue;
    readonly listGuildLinks: () => Promise<readonly LinkedGuild[]>;
    readonly now: () => Date;
}

/** Long first walks of existing channels stay with the regular pass. */
function canWalkLive(p: ChannelProgress): boolean {
    if (p.status === 'current') return true;
    return p.status === 'walking' && p.kind === 'thread' && p.afterId === '0';
}

/** Reads one channel's messages after the last archived one. */
export function liveWalk(deps: LiveWalkDeps): Walk {
    const { store, walker, walks } = deps;
    const progress = async (target: ArchiveTarget) =>
        (await store.channels(target.guildId, [target.channelId]))[0];
    return async (target) => {
        const links = await deps.listGuildLinks();
        if (!links.some((l) => l.discordGuildId === target.guildId)) return;
        await walks.run(target.channelId, async () => {
            let found = await progress(target);
            // A new thread is not in the guild snapshot yet.
            if (!found && target.kind === 'thread') {
                await store.ensureChannels([target], deps.now());
                found = await progress(target);
            }
            if (!found || !canWalkLive(found)) return;
            await walker.walk(found, Date.now() + LIVE_WALK_MS, true);
        });
    };
}

function targetOf(message: Message): ArchiveTarget | null {
    const { channel, guildId, channelId } = message;
    if (!guildId || !channel || !('parentId' in channel)) return null;
    return {
        channelId,
        guildId,
        kind: channel.isThread() ? 'thread' : 'channel',
        parentId: channel.parentId,
    };
}

/** Reports each new message's channel. Returns a function that stops it. */
export function listenToNewMessages(
    client: DiscordClient,
    notice: (target: ArchiveTarget) => void,
    excluded: ReadonlySet<string>,
    wrap: Wrap
): () => void {
    const onCreate = wrap('archive-new', (message: Message) => {
        const target = targetOf(message);
        if (target && inArchiveScope(message, excluded)) notice(target);
    });
    client.on(Events.MessageCreate, onCreate);
    return () => {
        client.off(Events.MessageCreate, onCreate);
    };
}

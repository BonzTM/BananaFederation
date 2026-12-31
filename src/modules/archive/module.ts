import { hostname } from 'node:os';
import type { Client as DiscordClient } from 'discord.js';
import type { Sequelize } from 'sequelize';
import type { FeatureModule, ModuleContext } from '../../core/modules/host';
import type { ModuleLogger } from '../../core/modules/isolation';
import { RepeatingTask } from '../../core/modules/loop';
import type { LinkedGuild } from '../../core/mapping/guildLink';
import type { GuildSnapshot } from '../../core/mapping/snapshot';
import { PostgresGuildSyncStore } from '../guild-sync';
import { KeyedQueue } from '../../core/util/keyedQueue';
import { listenToArchiveEdits } from './events';
import { LiveArchive, listenToNewMessages, liveWalk } from './liveArchive';
import { FileFetcher } from './fileFetch';
import { DiskFileStore } from './files';
import { MemberSnapshots, describe } from './members';
import { discordArchiveSource } from './source';
import { PostgresArchiveStore } from './store';
import { dueChannels, targetsFrom } from './targets';
import { ArchiveUpkeep } from './upkeep';
import { ArchiveReview } from './review';
import { ArchiveReviewStore } from './reviewStore';
import type { ArchiveTarget, ChannelProgress } from './types';
import { ArchiveWalker } from './walker';

export const MODULE_NAME = 'archive';

/** 'bfar': the archive loop, apart from the history and sync locks. */
export const ARCHIVE_LOCK_KEY = 0x62666172;
/** A pass stops starting new work after this long (it holds the lock). */
export const ARCHIVE_PASS_MS = 60_000;
const MAX_LINKS_PER_PASS = 50;
const BUSY_DELAY_MS = 1_000;
const IDLE_DELAY_MS = 5 * 60_000;
/** Lets guild-sync take its first snapshot before the first pass. */
const FIRST_DELAY_MS = 90_000;

export interface ArchiveDeps {
    readonly discordClient: DiscordClient;
    readonly sequelize: Sequelize;
    readonly listGuildLinks: () => Promise<readonly LinkedGuild[]>;
    readonly excludedChannels: ReadonlySet<string>;
    /** BF_ARCHIVE_DIR. */
    readonly dir: string;
    /** BF_ARCHIVE_MIN_FREE_GB, in bytes. */
    readonly minFreeBytes: number;
    readonly reviewChannels?: ReadonlySet<string>;
}

/** The pieces one pass uses, built once at start. */
export interface ArchiveParts {
    readonly store: Pick<
        PostgresArchiveStore,
        'ensureChannels' | 'channels' | 'totals'
    >;
    readonly snapshot: (linkId: string) => Promise<GuildSnapshot | null>;
    readonly review?: Pick<ArchiveReview, 'run'>;
    readonly walker: Pick<ArchiveWalker, 'walk'>;
    /** One walk per channel at a time, across the pass and live checks. */
    readonly walks: KeyedQueue;
    readonly upkeep: Pick<ArchiveUpkeep, 'retryFiles' | 'redactOptedOut'>;
    readonly logger: ModuleLogger;
}

/** Walks from the stored cursor: a live check may have moved it. */
function walkInTurn(
    parts: Pick<ArchiveParts, 'store' | 'walker' | 'walks'>,
    channel: ChannelProgress,
    deadline: number
) {
    return parts.walks.run(channel.channelId, async () => {
        const [fresh] = await parts.store.channels(channel.guildId, [
            channel.channelId,
        ]);
        if (!fresh || fresh.status === 'forbidden' || fresh.status === 'failed')
            return { more: false };
        return parts.walker.walk(fresh, deadline);
    });
}

/**
 * Walks one guild's due channels until the deadline. Returns true when
 * work is left. Errors outside a walk (a database read) are logged and
 * retried next pass: thrown, they would trip the add-on boundary.
 */
async function archiveGuild(
    parts: ArchiveParts,
    deps: Pick<ArchiveDeps, 'excludedChannels'>,
    link: LinkedGuild,
    eligible: Map<string, ArchiveTarget>,
    deadline: number,
    held: () => Promise<boolean>
): Promise<boolean> {
    const snapshot = await parts.snapshot(link.id);
    if (!snapshot || snapshot.guildId !== link.discordGuildId) return false;
    const now = new Date();
    const targets = targetsFrom(snapshot, deps.excludedChannels);
    if (Date.now() >= deadline || !(await held())) return true;
    await parts.store.ensureChannels(targets, now);
    for (const t of targets) eligible.set(t.channelId, t);
    const due = dueChannels(
        await parts.store.channels(
            link.discordGuildId,
            targets.map((t) => t.channelId)
        ),
        targets,
        now
    );
    for (const channel of due) {
        if (Date.now() >= deadline || !(await held())) return true;
        const result = await walkInTurn(parts, channel, deadline);
        if (result.more) return true;
    }
    return false;
}

/** Prioritize privacy cleanup before long walks and retries. */
export async function archivePass(
    parts: ArchiveParts,
    deps: Pick<
        ArchiveDeps,
        'excludedChannels' | 'listGuildLinks' | 'reviewChannels'
    >,
    held: () => Promise<boolean>
): Promise<boolean> {
    const deadline = Date.now() + ARCHIVE_PASS_MS;
    if (!(await held())) return true;
    try {
        await parts.upkeep.redactOptedOut();
    } catch (error) {
        parts.logger.warn(`[archive] Redaction: ${describe(error)}`);
        return true;
    }
    const eligible = new Map<string, ArchiveTarget>();
    let more = false;
    const links = await deps.listGuildLinks();
    for (const link of links.slice(0, MAX_LINKS_PER_PASS)) {
        try {
            more =
                (await archiveGuild(
                    parts,
                    deps,
                    link,
                    eligible,
                    deadline,
                    held
                )) || more;
        } catch (error) {
            parts.logger.warn(
                `[archive] Pass over guild link ${link.id}: ${describe(error)}`
            );
        }
        if (Date.now() >= deadline) return true;
    }
    if (!(await held())) return true;
    return finishPass(
        parts,
        eligible,
        deps.reviewChannels,
        deadline,
        held,
        more
    );
}

async function finishPass(
    parts: ArchiveParts,
    eligible: ReadonlyMap<string, ArchiveTarget>,
    selected: ReadonlySet<string> | undefined,
    deadline: number,
    held: () => Promise<boolean>,
    more: boolean
) {
    if (selected?.size && parts.review) {
        const targets = Array.from(selected).flatMap(
            (id) => eligible.get(id) ?? []
        );
        try {
            more = (await parts.review.run(targets, deadline, held)) || more;
        } catch (error) {
            parts.logger.warn(`[archive] Historical check: ${describe(error)}`);
        }
    }
    if (Date.now() >= deadline || !(await held())) return true;
    try {
        await parts.upkeep.retryFiles(deadline, Array.from(eligible.keys()));
    } catch (error) {
        parts.logger.warn(`[archive] Upkeep: ${describe(error)}`);
    }
    return more;
}

/** Builds the store, walker and upkeep over Discord and the volume. */
async function buildParts(
    deps: ArchiveDeps,
    context: ModuleContext
): Promise<ArchiveParts & { upkeep: ArchiveUpkeep; queue: KeyedQueue }> {
    const store = new PostgresArchiveStore(deps.sequelize);
    const files = new DiskFileStore(deps.dir, fetch, (hash) =>
        store.referenced(hash)
    );
    await files.init();
    const source = discordArchiveSource(deps.discordClient);
    const logger = context.logger;
    const now = () => new Date();
    const fetcher = new FileFetcher({
        store,
        files,
        minFreeBytes: deps.minFreeBytes,
        logger,
        now,
    });
    const queue = new KeyedQueue();
    const members = new MemberSnapshots({ store, source, logger, now });
    const sync = new PostgresGuildSyncStore(deps.sequelize);
    return {
        store,
        snapshot: (id) => sync.lastSnapshot(id, 'discord', true),
        queue,
        walks: new KeyedQueue(),
        review: new ArchiveReview({
            catalog: new ArchiveReviewStore(deps.sequelize),
            store,
            source,
            files,
            queue,
            logger,
            now,
        }),
        walker: new ArchiveWalker({
            queue,
            files,
            store,
            source,
            members,
            fetcher,
            logger,
            now,
        }),
        upkeep: new ArchiveUpkeep({
            store,
            source,
            fetcher,
            files,
            logger,
            now,
        }),
        logger,
    };
}

/** Logs totals when a pass did work, at most every LOG_EVERY_MS. */
const LOG_EVERY_MS = 10 * 60_000;

function progressLogger(parts: ArchiveParts) {
    let last = 0;
    return async (): Promise<void> => {
        if (Date.now() - last < LOG_EVERY_MS) return;
        last = Date.now();
        const t = await parts.store.totals();
        parts.logger.info(
            `[archive] ${t.current}/${t.channels} channels current, ${t.messages} messages, ${t.stored} files (${(t.bytes / 1024 ** 3).toFixed(1)} GiB), ${t.pending} files to fetch`
        );
    };
}

/** The loop's pass: one archive pass under the archive lock. */
function lockedPass(
    deps: ArchiveDeps,
    context: ModuleContext,
    parts: ArchiveParts
): () => Promise<boolean> {
    const holder = `${hostname()}:${process.pid}:archive`;
    const sync = new PostgresGuildSyncStore(deps.sequelize);
    const log = progressLogger(parts);
    return async () => {
        const result = await context.boundary.run(
            MODULE_NAME,
            'walk',
            async () => {
                const locked = await sync.withLeaderLock(
                    holder,
                    (held) => archivePass(parts, deps, held),
                    ARCHIVE_LOCK_KEY
                );
                await log();
                return locked.ran ? locked.value : false;
            }
        );
        return result.ok ? result.value : false;
    };
}

/** Follows new, edited and deleted messages. Returns the unsubscribe. */
function listenToArchive(
    deps: Pick<ArchiveDeps, 'discordClient' | 'excludedChannels'>,
    parts: { upkeep: ArchiveUpkeep; queue: KeyedQueue },
    live: LiveArchive,
    wrap: Parameters<typeof listenToNewMessages>[3]
): () => void {
    const { discordClient: client, excludedChannels: excluded } = deps;
    const stopNew = listenToNewMessages(
        client,
        (target) => live.notice(target),
        excluded,
        wrap
    );
    const stopEdits = listenToArchiveEdits(
        client,
        parts.upkeep,
        parts.queue,
        excluded,
        wrap
    );
    return () => {
        stopNew();
        stopEdits();
    };
}

/**
 * The archive add-on: keeps a local copy of the linked Discord servers'
 * messages (as the API returns them), each author's name and avatars, and
 * the files messages carry. It only reads Discord and writes to BananaFederation's
 * database and its volume, so it runs in every mode.
 */
export function createArchiveModule(deps: ArchiveDeps): FeatureModule {
    let task: RepeatingTask | null = null;
    let stopEvents: (() => void) | null = null;
    let live: LiveArchive | null = null;
    return {
        name: MODULE_NAME,
        async start(context: ModuleContext) {
            const parts = await buildParts(deps, context);
            live = new LiveArchive(
                liveWalk({
                    ...parts,
                    listGuildLinks: deps.listGuildLinks,
                    now: () => new Date(),
                }),
                context.logger
            );
            stopEvents = listenToArchive(deps, parts, live, (task, fn) =>
                context.boundary.handler(MODULE_NAME, task, fn)
            );
            task = new RepeatingTask(
                lockedPass(deps, context, parts),
                BUSY_DELAY_MS,
                IDLE_DELAY_MS
            );
            task.start(FIRST_DELAY_MS);
        },
        async stop() {
            stopEvents?.();
            stopEvents = null;
            await live?.stop();
            live = null;
            await task?.stop();
            task = null;
        },
    };
}

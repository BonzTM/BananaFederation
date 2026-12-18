import type { LinkedGuild } from '../../core/mapping/guildLink';
import type { ModuleLogger } from '../../core/modules/isolation';
import {
    OWNERSHIP_BATCH,
    OwnershipPaused,
    OwnershipLockTimeout,
    OwnershipNonMember,
    type FluxerOwnershipWriter,
    type OwnershipCopy,
    type OwnershipResult,
} from '../fluxer-db';
import type { OwnershipStore, Summary, Job } from './ownershipStore';

type Store = Pick<
    OwnershipStore,
    | 'seed'
    | 'due'
    | 'copies'
    | 'run'
    | 'fail'
    | 'waitForMember'
    | 'pendingThreads'
    | 'recordThreads'
    | 'current'
>;
type Writer = Pick<
    FluxerOwnershipWriter,
    'giveToMember' | 'giveThreadsToMember'
>;

const LOCK_LOG_INTERVAL_MS = 10 * 60_000;

export class OwnershipLockLog {
    private readonly links = new Map<string, { count: number; next: number }>();
    constructor(private readonly clock: () => number) {}

    skipped(link: string, logger: ModuleLogger) {
        const now = this.clock();
        const state = this.links.get(link) ?? { count: 0, next: now };
        state.count++;
        this.links.set(link, state);
        if (now < state.next) return;
        state.next = now + LOCK_LOG_INTERVAL_MS;
        logger.info(
            `[ownership] lock timeout, consecutive skips=${state.count}`
        );
    }

    reset(link: string) {
        const state = this.links.get(link);
        if (state) state.count = 0;
    }
}

function summarize(
    batch: OwnershipCopy[],
    rows: OwnershipResult[],
    apply: boolean
): Summary {
    const result = new Map(rows.map((r) => [r.message_id, r.outcome]));
    const more = batch.length === OWNERSHIP_BATCH;
    const summary: Summary = {
        apply,
        more,
        after: !apply && more ? batch[batch.length - 1].messageId : null,
        eligible: 0,
        given: 0,
        already: 0,
        refused: 0,
        outcomes: [],
    };
    if (!apply) {
        summary.eligible = rows.filter((r) => r.outcome === 'eligible').length;
        return summary;
    }
    for (const copy of batch) {
        const outcome = result.get(copy.messageId) ?? 'refused';
        if (outcome === 'eligible') throw new Error('Unexpected preview');
        summary[outcome]++;
        summary.outcomes.push({ id: copy.messageId, outcome });
    }
    return summary;
}

type Pending = Awaited<ReturnType<Store['pendingThreads']>>;
function refused(previous: Pending[number]['previous']) {
    if (previous === 'retry2') return 'refused';
    return previous === 'retry1' ? 'retry2' : 'retry1';
}

async function transferThreads(
    store: Store,
    writer: Writer,
    link: LinkedGuild,
    job: Job,
    apply: boolean,
    logger: ModuleLogger,
    starters: string[]
) {
    const backlog = await store.pendingThreads(link.id, job, starters);
    const fresh = starters.map((id) => ({ id, previous: null }));
    for (const group of [fresh, backlog]) {
        if (!group.length) continue;
        const rows = await writer.giveThreadsToMember(
            link.fluxerGuildId,
            job.fluxerUserId,
            group.map((t) => t.id),
            apply,
            () => store.current(link.id, job)
        );
        const outcomes = new Map(
            rows.map((row) => [row.thread_id, row.outcome])
        );
        if (apply) {
            await store.recordThreads(
                link.id,
                job,
                group.map(({ id, previous }) => ({
                    id,
                    outcome: outcomes.get(id) ?? refused(previous),
                }))
            );
        }
        const count = (value: string) =>
            rows.filter((row) => row.outcome === value).length;
        logger.info(
            `[ownership] threads ${apply ? 'given=' + count('given') : 'preview eligible=' + count('eligible')} already=${count('already')} refused=${group.length - rows.length}`
        );
    }
}

function ownedStarters(batch: OwnershipCopy[], rows: OwnershipResult[]) {
    const owned = new Set(
        rows.filter((r) => r.outcome !== 'eligible').map((r) => r.message_id)
    );
    return batch
        .filter((c) => c.channelId === c.messageId && owned.has(c.messageId))
        .map((c) => c.messageId);
}

async function transferMember(
    store: Store,
    writer: Writer,
    link: LinkedGuild,
    apply: boolean,
    logger: ModuleLogger,
    now: Date,
    locks: OwnershipLockLog,
    threads: boolean,
    job: Job
) {
    const batch = await store.copies(link.id, job, apply, now);
    let starters: string[] = [];
    const summary = await store.run(link.id, job, async (current) => {
        const rows = batch.length
            ? await writer.giveToMember(
                  link.fluxerGuildId,
                  job.fluxerUserId,
                  batch,
                  apply,
                  current
              )
            : [];
        if (batch.length) locks.reset(link.id);
        if (threads) starters = ownedStarters(batch, rows);
        return summarize(batch, rows, apply);
    });
    if (!summary) return false;
    if (batch.length)
        logger.info(
            apply
                ? `[ownership] given=${summary.given} already=${summary.already} refused=${summary.refused}`
                : `[ownership] preview eligible=${summary.eligible}`
        );
    if (threads)
        await transferThreads(
            store,
            writer,
            link,
            job,
            apply,
            logger,
            starters
        );
    return summary.more;
}

export async function ownershipPass(
    store: Store,
    writer: Writer,
    link: LinkedGuild,
    apply: boolean,
    logger: ModuleLogger,
    now: Date,
    locks: OwnershipLockLog,
    threads = true
) {
    await store.seed(link.id);
    let more = false;
    for (const job of await store.due(link.id)) {
        try {
            more =
                (await transferMember(
                    store,
                    writer,
                    link,
                    apply,
                    logger,
                    now,
                    locks,
                    threads,
                    job
                )) || more;
        } catch (error) {
            if (error instanceof OwnershipLockTimeout)
                locks.skipped(link.id, logger);
            if (error instanceof OwnershipPaused) continue;
            locks.reset(link.id);
            if (error instanceof OwnershipNonMember) {
                await store.waitForMember(link.id, job);
                if (!job.waiting)
                    logger.info('[ownership] waiting for guild membership=1');
                continue;
            }
            await store.fail(link.id, job);
            logger.warn('[ownership] failed batches=1');
        }
    }
    return more;
}

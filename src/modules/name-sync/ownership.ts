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
import type { OwnershipStore, Summary } from './ownershipStore';

type Store = Pick<
    OwnershipStore,
    'seed' | 'due' | 'copies' | 'run' | 'fail' | 'waitForMember'
>;
type Writer = Pick<FluxerOwnershipWriter, 'giveToMember'>;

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

export async function ownershipPass(
    store: Store,
    writer: Writer,
    link: LinkedGuild,
    apply: boolean,
    logger: ModuleLogger,
    now: Date,
    locks: OwnershipLockLog
) {
    await store.seed(link.id);
    let more = false;
    for (const job of await store.due(link.id)) {
        try {
            const batch = await store.copies(link.id, job, apply, now);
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
                return summarize(batch, rows, apply);
            });
            if (!summary) continue;
            more ||= summary.more;
            if (batch.length)
                logger.info(
                    apply
                        ? `[ownership] given=${summary.given} already=${summary.already} refused=${summary.refused}`
                        : `[ownership] preview eligible=${summary.eligible}`
                );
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

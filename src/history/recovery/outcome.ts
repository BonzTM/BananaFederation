import { randomUUID } from 'node:crypto';
import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES } from '../../addons/db/schema';
import { validMessageId } from '../../services/relayAttempt';
import type {
    HistoryJob,
    HistoryTarget,
    HistoryReceipt,
    SourceMessage,
} from '../types';

export function deliveryAttempt(
    job: HistoryJob,
    message: SourceMessage,
    target: HistoryTarget
) {
    return {
        id: randomUUID(),
        job: job.id,
        link: job.guildLinkId,
        channel: job.discordId,
        target: target.destination,
        hook: target.webhook.id,
        source: message.id,
        author: message.authorId,
        revision: message.revisionMs ?? null,
    };
}
export type Attempt = ReturnType<typeof deliveryAttempt>;
export type Outcome = HistoryReceipt | { rejection: number };

export function validOutcome(value: unknown): value is Outcome {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const o = value as Record<string, unknown>;
    if ('rejection' in o)
        return (
            Object.keys(o).length === 1 &&
            typeof o.rejection === 'number' &&
            [400, 401, 403, 404, 413, 422, 429].includes(o.rejection)
        );
    return (
        Object.keys(o).length === 2 &&
        validMessageId(o.messageId) &&
        typeof o.hash === 'string' &&
        /^[a-f0-9]{64}$/.test(o.hash)
    );
}

// One independent write only when normal settlement failed. The first write
// may have committed despite a lost response. Never recreate a reservation.
export async function preserveOutcome(
    db: Sequelize,
    attempt: Attempt,
    outcome: Outcome
) {
    if (!validOutcome(outcome)) return false;
    const rows = await db.query(
        `UPDATE ${TABLES.historyMessages} SET "deliveryOutcome"=$3::jsonb
         WHERE "discordMessageId"=$1 AND "attemptId"=$2 AND "fluxerMessageId" IS NULL
         AND "deliveryOutcome" IS NULL RETURNING "attemptId"`,
        {
            bind: [
                attempt.source,
                attempt.id,
                JSON.stringify({ attempt, outcome }),
            ],
            type: QueryTypes.SELECT,
        }
    );
    return rows.length === 1;
}

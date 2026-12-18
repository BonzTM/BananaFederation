import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { TABLES } from '../../core/db/schema';
import type { ArchiveTarget, RawMessage } from './types';

const C = TABLES.archiveChannels;
const M = TABLES.archiveMessages;
const ID = /^[1-9]\d{0,24}$/;
const DAY = 86_400_000;

export interface ReviewRange {
    channelId: string;
    guildId: string;
    after: string;
    through: string;
    failures: number;
}

export interface ReviewedPage {
    next: string;
    messages: RawMessage[];
    removed: string[];
}

function range(row: ReviewRange) {
    const { channelId, guildId, after, through, failures } = row;
    if (
        ![channelId, guildId, through].every(
            (id) => typeof id === 'string' && ID.test(id)
        ) ||
        typeof after !== 'string' ||
        (after !== '0' && !ID.test(after)) ||
        BigInt(after) >= BigInt(through) ||
        !Number.isSafeInteger(failures) ||
        failures < 0 ||
        failures > 5
    )
        throw new Error('Invalid archive review checkpoint');
    return row;
}

export function validateReview(r: ReviewRange, page: ReviewedPage) {
    range(r);
    const ids = [...page.messages.map((m) => m.id), ...page.removed];
    if (
        ids.length > 100 ||
        new Set(ids).size !== ids.length ||
        page.removed.length > 5 ||
        ids.some(
            (id) =>
                !ID.test(id) ||
                BigInt(id) <= BigInt(r.after) ||
                BigInt(id) > BigInt(page.next)
        ) ||
        page.messages.some(
            (m) =>
                m.channel_id !== r.channelId ||
                typeof m.json.content !== 'string'
        )
    )
        throw new Error('Invalid archive review');
}

export class ArchiveReviewStore {
    constructor(private readonly db: Sequelize) {}

    async due(targets: readonly ArchiveTarget[], now: Date) {
        if (!targets.length) return null;
        if (targets.length > 50)
            throw new Error('Too many archive review targets');
        const [row] = await this.db.query<ReviewRange>(
            `SELECT c."channelId",c."guildId",c."reviewAfter" AS after,
             COALESCE(c."reviewThrough",c."afterId") AS through,c."reviewFailures" AS failures
             FROM ${C} c JOIN jsonb_to_recordset($1::jsonb) AS t("channelId" text,"guildId" text)
             USING ("channelId","guildId")
             WHERE status='current' AND "afterId"<>'0' AND ("reviewDue" IS NULL OR "reviewDue"<=$2)
             ORDER BY "reviewDue" NULLS FIRST, c."channelId" LIMIT 1`,
            { bind: [JSON.stringify(targets), now], type: QueryTypes.SELECT }
        );
        return row ? range(row) : null;
    }

    // Snowflakes are text. Scan each decimal width with the existing
    // (channelId, messageId) index, then merge the bounded results numerically.
    async local(r: ReviewRange) {
        const rows = await this.db.query<{ messageId: string }>(
            `SELECT p."messageId" FROM generate_series(length($3::text),length($4::text)) AS w
             CROSS JOIN LATERAL (
               SELECT "messageId" FROM ${M}
               WHERE "channelId"=$1 AND "guildId"=$2 AND NOT redacted
               AND length("messageId")=w
               AND "messageId">CASE WHEN w=length($3) THEN $3 ELSE repeat('0',w) END
               AND "messageId"<=CASE WHEN w=length($4) THEN $4 ELSE repeat('9',w) END
               ORDER BY "messageId" LIMIT 100
             ) p ORDER BY w,p."messageId" LIMIT 100`,
            {
                bind: [r.channelId, r.guildId, r.after, r.through],
                type: QueryTypes.SELECT,
            }
        );
        return rows.map(({ messageId }) => {
            if (typeof messageId !== 'string' || !ID.test(messageId))
                throw new Error('Invalid archived ID');
            return messageId;
        });
    }

    async defer(r: ReviewRange, now: Date, transient: boolean) {
        const count = Math.min(r.failures + 1, 5);
        const delay = transient && count < 5 ? 60_000 * 2 ** (count - 1) : DAY;
        await this.db.query(
            `UPDATE ${C} SET "reviewFailures"=$1,"reviewDue"=$2
             WHERE "channelId"=$3 AND "guildId"=$4 AND "reviewAfter"=$5 AND "reviewFailures"=$6 AND COALESCE("reviewThrough","afterId")=$7 AND ("reviewDue" IS NULL OR "reviewDue"<=$8)`,
            {
                bind: [
                    count,
                    new Date(now.getTime() + delay),
                    r.channelId,
                    r.guildId,
                    r.after,
                    r.failures,
                    r.through,
                    now,
                ],
            }
        );
    }
}

// This update also locks the channel. Roll back on any message or file error.
export async function checkpoint(
    db: Sequelize,
    transaction: Transaction,
    r: ReviewRange,
    next: string,
    now: Date
) {
    if (
        !ID.test(next) ||
        BigInt(next) <= BigInt(r.after) ||
        BigInt(next) > BigInt(r.through)
    )
        throw new Error('Invalid review progress');
    const done = next === r.through;
    const rows = await db.query(
        `UPDATE ${C} SET "reviewAfter"=$1,"reviewThrough"=$2,"reviewDue"=$3,"reviewFailures"=0
         WHERE "channelId"=$4 AND "guildId"=$5 AND status='current' AND "reviewAfter"=$6
           AND COALESCE("reviewThrough","afterId")=$7 AND "reviewFailures"=$8
           AND ("reviewDue" IS NULL OR "reviewDue"<=$9) RETURNING 1`,
        {
            transaction,
            type: QueryTypes.SELECT,
            bind: [
                done ? '0' : next,
                done ? null : r.through,
                new Date(now.getTime() + (done ? DAY : 0)),
                r.channelId,
                r.guildId,
                r.after,
                r.through,
                r.failures,
                now,
            ],
        }
    );
    if (rows.length !== 1) throw new Error('Stale review checkpoint');
}

import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES } from '../../../core/db/schema';
import type { Side } from '../types';

/**
 * The database reads catch-up needs. message_links and queued_messages
 * are relay tables. The history tables require successful add-on migrations.
 *
 * Message IDs are stored as text. A newer snowflake is never shorter, so
 * ordering by length, then text, finds the newest.
 */

export interface LinkedChannels {
    readonly id: string;
    readonly discordChannelId: string;
    readonly fluxerChannelId: string;
}

export interface CatchUpStore {
    cursor(id: string, side: Side): Promise<string | null>;
    advance(id: string, side: Side, afterId: string): Promise<void>;
    /** Newest message of `side` the link bridged before `before`. */
    newestBridged(
        channelLinkId: string,
        side: Side,
        before: Date
    ): Promise<string | null>;
    /** Newest history copy of `side` in the linked channel. */
    newestHistoryCopy(link: LinkedChannels, side: Side): Promise<string | null>;
    /** True while a copy of the message waits in the retry queue. */
    isQueued(side: Side, messageId: string): Promise<boolean>;
    /** True when the message is a history original or copy. */
    isHistoryCopy(side: Side, messageId: string): Promise<boolean>;
}

type Row = Record<string, unknown>;

const DIRECTION: Record<Side, string> = {
    discord: 'discord_to_fluxer',
    fluxer: 'fluxer_to_discord',
};

const COLUMN: Record<Side, string> = {
    discord: '"discordMessageId"',
    fluxer: '"fluxerMessageId"',
};

function newestOrder(column: string): string {
    return `ORDER BY LENGTH(${column}) DESC, ${column} DESC LIMIT 1`;
}

function firstId(rows: readonly Row[]): string | null {
    const id = rows[0]?.id;
    return typeof id === 'string' && id !== '' ? id : null;
}

export class SqlCatchUpStore implements CatchUpStore {
    constructor(
        private readonly db: Sequelize,
        /** True once the add-on tables exist (src/core/modules/state.ts). */
        private readonly historyReady: () => boolean
    ) {}

    async cursor(id: string, side: Side): Promise<string | null> {
        const rows = await this.db.query<Row>(
            `SELECT "afterId" AS id FROM relay_checkpoints WHERE "channelLinkId"=$1 AND side=$2`,
            { bind: [id, side], type: QueryTypes.SELECT }
        );
        const cursor = firstId(rows);
        if (rows.length && (!cursor || !/^\d{1,20}$/.test(cursor)))
            throw new Error('Invalid recovery checkpoint');
        return cursor;
    }

    async advance(id: string, side: Side, afterId: string): Promise<void> {
        if (!/^\d{1,20}$/.test(afterId))
            throw new Error('Invalid recovery cursor');
        await this.db.query(
            `INSERT INTO relay_checkpoints ("channelLinkId",side,"afterId","checkedAt") VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
            ON CONFLICT ("channelLinkId",side) DO UPDATE SET "afterId"=excluded."afterId","checkedAt"=CURRENT_TIMESTAMP
            WHERE LENGTH(excluded."afterId")>LENGTH(relay_checkpoints."afterId")
            OR (LENGTH(excluded."afterId")=LENGTH(relay_checkpoints."afterId") AND excluded."afterId">=relay_checkpoints."afterId")`,
            { bind: [id, side, afterId] }
        );
    }

    async newestBridged(
        channelLinkId: string,
        side: Side,
        before: Date
    ): Promise<string | null> {
        const column = COLUMN[side];
        const rows = await this.db.query<Row>(
            `SELECT ${column} AS id FROM message_links
             WHERE "channelLinkId" = :channelLinkId AND "createdAt" < :before
             ${newestOrder(column)}`,
            { replacements: { channelLinkId, before }, type: QueryTypes.SELECT }
        );
        return firstId(rows);
    }

    async isQueued(side: Side, messageId: string): Promise<boolean> {
        const rows = await this.db.query<Row>(
            `SELECT 1 AS found FROM queued_messages
             WHERE direction = :direction AND "sourceMessageId" = :messageId
             LIMIT 1`,
            {
                replacements: { direction: DIRECTION[side], messageId },
                type: QueryTypes.SELECT,
            }
        );
        return rows.length > 0;
    }

    async newestHistoryCopy(
        link: LinkedChannels,
        side: Side
    ): Promise<string | null> {
        if (!this.historyReady()) return null;
        const rows =
            side === 'discord'
                ? await this.newestHistoryOriginal(link.discordChannelId)
                : await this.newestHistoryFluxerCopy(link.fluxerChannelId);
        return firstId(rows);
    }

    async isHistoryCopy(side: Side, messageId: string): Promise<boolean> {
        if (!this.historyReady()) return false;
        const rows = await this.db.query<Row>(
            `SELECT 1 AS found FROM ${TABLES.historyMessages}
             WHERE ${COLUMN[side]} = :messageId LIMIT 1`,
            { replacements: { messageId }, type: QueryTypes.SELECT }
        );
        return rows.length > 0;
    }

    private newestHistoryOriginal(discordChannelId: string): Promise<Row[]> {
        const column = 'm."discordMessageId"';
        return this.db.query<Row>(
            `SELECT ${column} AS id FROM ${TABLES.historyMessages} m
             JOIN ${TABLES.historyJobs} j ON j.id = m."jobId"
             WHERE j.kind = 'channel' AND j."discordId" = :discordChannelId
             ${newestOrder(column)}`,
            { replacements: { discordChannelId }, type: QueryTypes.SELECT }
        );
    }

    private newestHistoryFluxerCopy(fluxerChannelId: string): Promise<Row[]> {
        const column = 'm."fluxerMessageId"';
        return this.db.query<Row>(
            `SELECT ${column} AS id FROM ${TABLES.historyMessages} m
             WHERE m."fluxerTargetId" = :fluxerChannelId
               AND ${column} IS NOT NULL
             ${newestOrder(column)}`,
            { replacements: { fluxerChannelId }, type: QueryTypes.SELECT }
        );
    }
}

// Include unsent copies and receipts even when no link exists yet.
export async function deleteCandidates(
    db: Sequelize,
    side: Side,
    ids: string[]
) {
    const column = COLUMN[side];
    const rows = await db.query<{ id: string }>(
        `SELECT ${column} AS id FROM message_links WHERE ${column} = ANY($1::text[])
         UNION SELECT "sourceMessageId" AS id FROM queued_messages
         WHERE direction = $2 AND "sourceMessageId" = ANY($1::text[])`,
        { bind: [ids, DIRECTION[side]], type: QueryTypes.SELECT }
    );
    return new Set(rows.map((row) => row.id));
}

import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES, type SnapshotSide } from '../../core/db/schema';
import { StoreDataError, type Row } from '../../core/db/storeData';
import type { ThreadMessage } from '../../core/mapping/threadMessages';

/** The database access the thread relay needs. */
export interface ThreadRelayStore {
    /** The active thread pair that holds this thread, on either side. */
    findThreadPair(
        side: SnapshotSide,
        threadId: string
    ): Promise<{
        guildLinkId: string;
        discordId: string;
        fluxerId: string;
    } | null>;
    saveThreadMessage(message: ThreadMessage, now: Date): Promise<void>;
    findThreadMessage(
        side: SnapshotSide,
        messageId: string
    ): Promise<ThreadMessage | null>;
    deleteThreadMessage(side: SnapshotSide, messageId: string): Promise<void>;
    /**
     * True when history import copied this Discord reply, or covered it:
     * it is at or before the cutoff of the thread's finished history job.
     */
    historyCovers?(
        discordThreadId: string,
        discordMessageId: string
    ): Promise<boolean>;
}

export class PostgresThreadStore {
    constructor(private readonly db: Sequelize) {
        if (db.getDialect() !== 'postgres') {
            throw new StoreDataError('guild-sync needs Postgres');
        }
    }

    async saveThreadMessage(message: ThreadMessage, now: Date): Promise<void> {
        await this.db.query(
            `INSERT INTO ${TABLES.threadMessages} ("guildLinkId", "discordThreadId", "fluxerThreadId", "discordMessageId", "fluxerMessageId", "createdAt")
             VALUES ($1, $2, $3, $4, $5, $6)`,
            {
                bind: [
                    message.guildLinkId,
                    message.discordThreadId,
                    message.fluxerThreadId,
                    message.discordMessageId,
                    message.fluxerMessageId,
                    now,
                ],
            }
        );
    }

    async deleteThreadMessage(
        side: SnapshotSide,
        messageId: string
    ): Promise<void> {
        const column =
            side === 'discord' ? 'discordMessageId' : 'fluxerMessageId';
        await this.db.query(
            `DELETE FROM ${TABLES.threadMessages} WHERE "${column}" = $1`,
            { bind: [messageId] }
        );
    }

    /** Snowflakes compare as numbers: left-padded to 20 digits, as text. */
    async historyCovers(
        discordThreadId: string,
        discordMessageId: string
    ): Promise<boolean> {
        const rows = await this.db.query<Row>(
            `SELECT 1 FROM ${TABLES.historyMessages} WHERE "discordMessageId" = $1
             UNION ALL
             SELECT 1 FROM ${TABLES.historyJobs}
             WHERE kind = 'thread' AND "discordId" = $2 AND status = 'done'
               AND lpad("cutoffId", 20, '0') >= lpad($3, 20, '0')
             LIMIT 1`,
            {
                bind: [discordMessageId, discordThreadId, discordMessageId],
                type: QueryTypes.SELECT,
            }
        );
        return rows.length > 0;
    }
}

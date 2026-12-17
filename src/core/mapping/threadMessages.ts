import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES, type SnapshotSide } from '../db/schema';
import { StoreDataError, type Row } from '../db/storeData';

/** The two copies of one message relayed inside a thread. */
export interface ThreadMessage {
    readonly guildLinkId: string;
    readonly discordThreadId: string;
    readonly fluxerThreadId: string;
    readonly discordMessageId: string;
    readonly fluxerMessageId: string;
}

export class PostgresThreadMessages {
    constructor(private readonly db: Sequelize) {
        if (db.getDialect() !== 'postgres') {
            throw new StoreDataError('guild-sync needs Postgres');
        }
    }

    async findThreadPair(side: SnapshotSide, threadId: string) {
        const column = side === 'discord' ? 'discordId' : 'fluxerId';
        const rows = await this.db.query<Row>(
            `SELECT "guildLinkId", "discordId", "fluxerId" FROM ${TABLES.objectMap}
             WHERE kind = 'thread' AND state = 'active' AND "${column}" = $1 LIMIT 1`,
            { bind: [threadId], type: QueryTypes.SELECT }
        );
        const row = rows[0];
        if (
            typeof row?.guildLinkId !== 'string' ||
            typeof row.discordId !== 'string' ||
            typeof row.fluxerId !== 'string'
        ) {
            return null;
        }
        return {
            guildLinkId: row.guildLinkId,
            discordId: row.discordId,
            fluxerId: row.fluxerId,
        };
    }

    async findThreadMessage(
        side: SnapshotSide,
        messageId: string
    ): Promise<ThreadMessage | null> {
        const column =
            side === 'discord' ? 'discordMessageId' : 'fluxerMessageId';
        const rows = await this.db.query<Row>(
            `SELECT "guildLinkId", "discordThreadId", "fluxerThreadId", "discordMessageId", "fluxerMessageId"
             FROM ${TABLES.threadMessages} WHERE "${column}" = $1 LIMIT 1`,
            { bind: [messageId], type: QueryTypes.SELECT }
        );
        const row = rows[0];
        if (!row) return null;
        const text = (field: string) => {
            const value = row[field];
            if (typeof value !== 'string') {
                throw new StoreDataError(`thread message ${field} is missing`);
            }
            return value;
        };
        return {
            guildLinkId: text('guildLinkId'),
            discordThreadId: text('discordThreadId'),
            fluxerThreadId: text('fluxerThreadId'),
            discordMessageId: text('discordMessageId'),
            fluxerMessageId: text('fluxerMessageId'),
        };
    }
}

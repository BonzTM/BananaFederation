import { randomUUID } from 'node:crypto';
import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES, type SnapshotSide } from '../addons/db/schema';
import { validMessageId } from '../services/relayAttempt';
import type { ThreadPair } from './threadMirror';

export interface ThreadScan extends ThreadPair {
    mapId: string;
    side: SnapshotSide;
    afterId: string | null;
}

export interface ThreadReply {
    from: SnapshotSide;
    pair: ThreadPair;
    sourceId: string;
    send: () => Promise<string>;
    now: Date;
}

export interface ThreadRecovery {
    cursor(side: SnapshotSide, threadId: string): Promise<ThreadScan | null>;
    advance(scan: ThreadScan, afterId: string): Promise<void>;
    deliver(reply: ThreadReply): Promise<void>;
}

const checkpoints = TABLES.threadCheckpoints;
const attempts = TABLES.threadDeliveries;
const maps = TABLES.objectMap;
const pairs = TABLES.threadMessages;

function boundPair(pair: ThreadPair) {
    if (
        !validMessageId(pair.discordId) ||
        !validMessageId(pair.fluxerId) ||
        !pair.guildLinkId
    )
        throw new Error('Invalid thread pair');
    return [pair.guildLinkId, pair.discordId, pair.fluxerId];
}

// PostgreSQL owns both the reservation and the final mapping. No transaction
// or connection is held while the webhook is in flight.
export class PostgresThreadRecovery implements ThreadRecovery {
    constructor(private readonly db: Sequelize) {}

    async cursor(side: SnapshotSide, threadId: string) {
        const field = side === 'discord' ? 'discordId' : 'fluxerId';
        if (!validMessageId(threadId)) throw new Error('Invalid thread ID');
        const rows = await this.db.query<ThreadScan>(
            `SELECT m.id AS "mapId",m."guildLinkId",m."discordId",m."fluxerId", c."afterId"::text
             FROM ${maps} m LEFT JOIN ${checkpoints} c ON c."mapId"=m.id AND c.side=$1
             AND c."discordId"=m."discordId" AND c."fluxerId"=m."fluxerId"
             WHERE m.kind='thread' AND m.state='active' AND m."${field}"=$2 LIMIT 2`,
            { bind: [side, threadId], type: QueryTypes.SELECT }
        );
        if (!rows.length) return null;
        const row = rows[0];
        if (
            rows.length !== 1 ||
            !row.mapId ||
            (row.afterId !== null && !validMessageId(row.afterId))
        )
            throw new Error('Invalid thread checkpoint');
        boundPair(row);
        return { ...row, side };
    }

    async advance(scan: ThreadScan, afterId: string) {
        if (!validMessageId(afterId)) throw new Error('Invalid thread cursor');
        const rows = await this.db.query(
            `INSERT INTO ${checkpoints} AS c ("mapId",side,"discordId","fluxerId","afterId")
             SELECT id,$5,"discordId","fluxerId",$6::numeric FROM ${maps}
             WHERE "guildLinkId"=$1 AND "discordId"=$2 AND "fluxerId"=$3 AND id=$4
             AND kind='thread' AND state='active'
             ON CONFLICT ("mapId",side) DO UPDATE SET
             "discordId"=EXCLUDED."discordId","fluxerId"=EXCLUDED."fluxerId","afterId"=EXCLUDED."afterId"
             WHERE c."discordId"<>EXCLUDED."discordId" OR c."fluxerId"<>EXCLUDED."fluxerId"
             OR c."afterId"<=EXCLUDED."afterId" RETURNING "mapId"`,
            {
                bind: [...boundPair(scan), scan.mapId, scan.side, afterId],
                type: QueryTypes.SELECT,
            }
        );
        if (rows.length !== 1) throw new Error('Stale thread checkpoint');
    }

    async deliver(reply: ThreadReply) {
        if (!validMessageId(reply.sourceId))
            throw new Error('Invalid source ID');
        const reservation = await this.reserve(reply);
        if (reservation) {
            const id = await reply.send();
            if (!validMessageId(id))
                throw new Error('Missing thread delivery receipt');
            await this.record(reservation, id);
        }
        // An earlier process may have received the POST response but failed
        // before recording the mapping. Only a matching receipt permits repair.
        await this.finish(reply);
    }

    private async reserve({ from, pair, sourceId, now }: ThreadReply) {
        const id = randomUUID();
        const field =
            from === 'discord' ? 'discordMessageId' : 'fluxerMessageId';
        return this.db.transaction(async (transaction) => {
            const rows = await this.db.query(
                `INSERT INTO ${attempts} (id,"mapId","guildLinkId","discordId","fluxerId",side,"messageId","createdAt")
             SELECT $4,id,"guildLinkId","discordId","fluxerId",$5,$6,$7 FROM ${maps}
             WHERE "guildLinkId"=$1 AND "discordId"=$2 AND "fluxerId"=$3 AND kind='thread' AND state='active'
             AND NOT EXISTS (SELECT 1 FROM ${pairs} WHERE "${field}"=$6)
             ON CONFLICT (side,"messageId") DO NOTHING RETURNING id`,
                {
                    bind: [...boundPair(pair), id, from, sourceId, now],
                    type: QueryTypes.SELECT,
                    transaction,
                }
            );
            if (rows.length !== 1) return null;
            // A concurrent mapper might remove its reservation after our INSERT
            // took its snapshot. Recheck under the newly acquired unique key.
            const existing = await this.db.query(
                `SELECT 1 FROM ${pairs} WHERE "${field}"=$1 LIMIT 1`,
                { bind: [sourceId], type: QueryTypes.SELECT, transaction }
            );
            if (existing.length)
                throw new Error('Thread message already mapped');
            return id;
        });
    }

    private async record(id: string, receipt: string) {
        const rows = await this.db.query(
            `UPDATE ${attempts} SET "receiptId"=$2 WHERE id=$1 AND "receiptId" IS NULL RETURNING id`,
            { bind: [id, receipt], type: QueryTypes.SELECT }
        );
        if (rows.length !== 1) throw new Error('Thread receipt write failed');
    }

    private async finish({ from, pair, sourceId }: ThreadReply) {
        // A conflicting mapping fails the whole statement, retaining the receipt.
        const rows = await this.db.query(
            `WITH ready AS (
              DELETE FROM ${attempts} a USING ${maps} m
              WHERE m.id=a."mapId" AND m.kind='thread' AND m.state='active'
                AND m."guildLinkId"=a."guildLinkId" AND m."discordId"=a."discordId" AND m."fluxerId"=a."fluxerId"
                AND a."guildLinkId"=$1 AND a."discordId"=$2 AND a."fluxerId"=$3
                AND a.side=$4 AND a."messageId"=$5 AND a."receiptId" IS NOT NULL
              RETURNING a.*
             ) INSERT INTO ${pairs} ("guildLinkId","discordThreadId","fluxerThreadId","discordMessageId","fluxerMessageId","createdAt")
             SELECT "guildLinkId","discordId","fluxerId",
               CASE WHEN side='discord' THEN "messageId" ELSE "receiptId" END,
               CASE WHEN side='fluxer' THEN "messageId" ELSE "receiptId" END,
               "createdAt" FROM ready RETURNING id`,
            {
                bind: [...boundPair(pair), from, sourceId],
                type: QueryTypes.SELECT,
            }
        );
        if (rows.length !== 1) throw new Error('Thread delivery needs review');
    }
}

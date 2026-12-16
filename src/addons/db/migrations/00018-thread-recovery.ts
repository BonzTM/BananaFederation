import { type QueryInterface } from 'sequelize';
import { TABLES } from '../schema';

type Migration = { context: QueryInterface };

// Checkpoints belong to one mapping. An unresolved POST must outlive even a
// mapping reset, so deliveries deliberately have no cascading foreign key.
export async function up({ context: qi }: Migration) {
    await qi.sequelize.transaction(async (transaction) => {
        await qi.sequelize.query(
            `CREATE TABLE ${TABLES.threadCheckpoints} (
            "mapId" uuid NOT NULL REFERENCES ${TABLES.objectMap}(id) ON DELETE CASCADE,
            side text NOT NULL CHECK (side IN ('discord','fluxer')),
            "discordId" text NOT NULL, "fluxerId" text NOT NULL,
            "afterId" numeric(20,0) NOT NULL CHECK ("afterId" BETWEEN 1 AND 18446744073709551615),
            PRIMARY KEY ("mapId",side)
        )`,
            { transaction }
        );
        await qi.sequelize.query(
            `CREATE TABLE ${TABLES.threadDeliveries} (
            id uuid PRIMARY KEY, "mapId" uuid NOT NULL, "guildLinkId" uuid NOT NULL,
            side text NOT NULL CHECK (side IN ('discord','fluxer')),
            "discordId" text NOT NULL, "fluxerId" text NOT NULL,
            "messageId" text NOT NULL, "receiptId" text,
            "createdAt" timestamptz NOT NULL,
            UNIQUE (side, "messageId")
        )`,
            { transaction }
        );
    });
}

export async function down({ context: qi }: Migration) {
    await qi.sequelize.transaction(async (transaction) => {
        await qi.sequelize.query(
            `LOCK TABLE ${TABLES.threadDeliveries} IN ACCESS EXCLUSIVE MODE`,
            { transaction }
        );
        const [rows] = await qi.sequelize.query(
            `SELECT 1 FROM ${TABLES.threadDeliveries} LIMIT 1`,
            { transaction }
        );
        if (rows.length) throw new Error('Unresolved thread deliveries');
        await qi.dropTable(TABLES.threadDeliveries, { transaction });
        await qi.dropTable(TABLES.threadCheckpoints, { transaction });
    });
}

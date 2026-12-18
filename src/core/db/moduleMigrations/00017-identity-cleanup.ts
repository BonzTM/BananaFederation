import { DataTypes, type QueryInterface } from 'sequelize';
import { TABLES } from '../schema';

// Capture only guilds linked at unlink time. A later link must never inherit old cleanup.
export async function up({ context: qi }: { context: QueryInterface }) {
    await qi.createTable(TABLES.identityCleanup, {
        guildLinkId: {
            type: DataTypes.UUID,
            primaryKey: true,
            references: { model: 'guild_links', key: 'id' },
            onDelete: 'CASCADE',
        },
        fluxerUserId: { type: DataTypes.STRING, primaryKey: true },
        discordUserId: { type: DataTypes.STRING, allowNull: false },
        requestedAt: { type: DataTypes.DATE, allowNull: false },
    });
}
export async function down({ context: qi }: { context: QueryInterface }) {
    const [rows] = await qi.sequelize.query(
        `SELECT 1 FROM ${TABLES.identityCleanup} LIMIT 1`
    );
    if (rows.length) throw new Error('Pending unlink cleanup');
    await qi.dropTable(TABLES.identityCleanup);
}

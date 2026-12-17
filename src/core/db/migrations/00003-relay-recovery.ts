import { DataTypes } from 'sequelize';
import type { Migration } from '../migrator';

// A message link cannot establish how far the source was actually read.
export const up: Migration = async ({ context: qi }) => {
    await qi.sequelize.transaction(async (transaction) => {
        await qi.addColumn(
            'queued_messages',
            'deliveredMessageId',
            { type: DataTypes.STRING, allowNull: true },
            { transaction }
        );
        await qi.addColumn(
            'queued_messages',
            'uncertain',
            { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
            { transaction }
        );
        await qi.addColumn(
            'queued_messages',
            'retryAfter',
            { type: DataTypes.DATE, allowNull: true },
            { transaction }
        );
        await qi.addIndex('queued_messages', ['direction', 'sourceMessageId'], {
            name: 'queued_message_source',
            unique: true,
            transaction,
        });
        await qi.createTable(
            'relay_checkpoints',
            {
                channelLinkId: {
                    type: DataTypes.UUID,
                    allowNull: false,
                    primaryKey: true,
                    references: { model: 'channel_links', key: 'id' },
                    onDelete: 'CASCADE',
                },
                side: {
                    type: DataTypes.STRING,
                    allowNull: false,
                    primaryKey: true,
                },
                afterId: { type: DataTypes.STRING, allowNull: false },
                checkedAt: { type: DataTypes.DATE, allowNull: false },
            },
            { transaction }
        );
    });
};

export const down: Migration = async ({ context: qi }) => {
    await qi.sequelize.transaction(async (transaction) => {
        const [rows] = await qi.sequelize.query(
            'SELECT 1 FROM queued_messages LIMIT 1',
            { transaction }
        );
        if (rows.length)
            throw new Error(
                'Drain the queue and resolve receipts before rollback'
            );
        await qi.removeIndex('queued_messages', 'queued_message_source', {
            transaction,
        });
        await qi.dropTable('relay_checkpoints', { transaction });
        await qi.removeColumn('queued_messages', 'retryAfter', { transaction });
        await qi.removeColumn('queued_messages', 'uncertain', { transaction });
        await qi.removeColumn('queued_messages', 'deliveredMessageId', {
            transaction,
        });
    });
};

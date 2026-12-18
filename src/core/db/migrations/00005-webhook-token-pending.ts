import { DataTypes } from 'sequelize';
import type { Migration } from '../migrator';

// Offline recovery only. Deliberately absent from ChannelLinkModel.
export const up: Migration = async ({ context }) => {
    await context.addColumn('channel_links', 'fluxerWebhookTokenPending', {
        type: DataTypes.TEXT,
        allowNull: true,
    });
};

export const down: Migration = async ({ context }) => {
    await context.sequelize.transaction(async (transaction) => {
        await context.sequelize.query(
            `LOCK TABLE channel_links IN ACCESS EXCLUSIVE MODE;
            DO $$ BEGIN
                IF EXISTS(SELECT FROM channel_links WHERE "fluxerWebhookTokenPending" IS NOT NULL) THEN
                    RAISE EXCEPTION 'Recover pending webhook rotations before rollback';
                END IF;
            END $$`,
            { transaction }
        );
        await context.removeColumn(
            'channel_links',
            'fluxerWebhookTokenPending',
            { transaction }
        );
    });
};

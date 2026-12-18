import { DataTypes, literal } from 'sequelize';
import type { Migration } from '../migrator';

const table = 'fluxer_webhook_rotations';
export const up: Migration = async ({ context }) => {
    await context.createTable(table, {
        webhookId: { type: DataTypes.TEXT, primaryKey: true },
        pendingToken: { type: DataTypes.TEXT, allowNull: false },
        createdAt: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: literal('now()'),
        },
    });
};
export const down: Migration = async ({ context }) => {
    await context.sequelize.transaction(async (transaction) => {
        await context.sequelize.query(
            `LOCK TABLE fluxer_webhook_rotations IN ACCESS EXCLUSIVE MODE;
        DO $$ BEGIN
            IF EXISTS(SELECT FROM fluxer_webhook_rotations) THEN
                RAISE EXCEPTION 'Recover pending webhook rotations before rollback';
            END IF;
        END $$`,
            { transaction }
        );
        await context.dropTable(table, { transaction });
    });
};

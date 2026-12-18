import type { QueryInterface } from 'sequelize';
import { TABLES } from '../schema';
type Migration = { context: QueryInterface };

export async function up({ context }: Migration) {
    await context.sequelize.query(`ALTER TABLE ${TABLES.ownershipCopies}
 ADD COLUMN "threadRetryAt" timestamptz,
 ADD COLUMN "threadOutcome" text CHECK ("threadOutcome" IN ('given','already','retry1','retry2','refused'))`);
}
export async function down({ context }: Migration) {
    await context.sequelize.query(
        `ALTER TABLE ${TABLES.ownershipCopies} DROP COLUMN "threadRetryAt", DROP COLUMN "threadOutcome"`
    );
}

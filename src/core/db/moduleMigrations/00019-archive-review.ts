import type { QueryInterface } from 'sequelize';
import { TABLES } from '../schema';

type Migration = { context: QueryInterface };

// A historical sweep must never rewind or advance the ordinary walk.
// Discarding these fields on rollback only restarts the optional sweep.
export async function up({ context }: Migration) {
    await context.sequelize.query(
        `ALTER TABLE ${TABLES.archiveChannels}
         ADD COLUMN "reviewAfter" text NOT NULL DEFAULT '0',
         ADD COLUMN "reviewThrough" text,
         ADD COLUMN "reviewDue" timestamptz,
         ADD COLUMN "reviewFailures" integer NOT NULL DEFAULT 0`
    );
}

export async function down({ context }: Migration) {
    await context.sequelize.query(
        `ALTER TABLE ${TABLES.archiveChannels}
         DROP COLUMN "reviewAfter", DROP COLUMN "reviewThrough",
         DROP COLUMN "reviewDue", DROP COLUMN "reviewFailures"`
    );
}

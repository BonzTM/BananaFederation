import type { QueryInterface } from 'sequelize';
import { TABLES } from '../schema';

type Migration = { context: QueryInterface };

export async function up({ context }: Migration) {
    await context.sequelize.query(`
        ALTER TABLE ${TABLES.settings} ADD COLUMN "historyResult" text;
        CREATE TABLE ${TABLES.historySkips} (
            "jobId" uuid REFERENCES ${TABLES.historyJobs}(id) ON DELETE CASCADE,
            ordinal integer CHECK (ordinal > 0),
            "discordMessageId" varchar(20) NOT NULL,
            "skippedAt" timestamptz NOT NULL,
            reason varchar(100) NOT NULL,
            PRIMARY KEY ("jobId", ordinal)
        )`);
}

export async function down({ context }: Migration) {
    await context.sequelize.query(`
        DROP TABLE ${TABLES.historySkips};
        ALTER TABLE ${TABLES.settings} DROP COLUMN "historyResult"`);
}

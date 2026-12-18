import type { QueryInterface } from 'sequelize';
import { TABLES } from '../schema';
type Migration = { context: QueryInterface };

export async function up({ context }: Migration) {
    await context.sequelize.transaction(async (transaction) => {
        await context.sequelize.query(
            `CREATE TABLE ${TABLES.ownershipJobs} (
 "guildLinkId" uuid REFERENCES guild_links(id) ON DELETE CASCADE,
 "discordUserId" text, "fluxerUserId" text NOT NULL, "linkedAt" timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','previewed','done')),
 eligible integer NOT NULL DEFAULT 0, given integer NOT NULL DEFAULT 0,
 already integer NOT NULL DEFAULT 0, refused integer NOT NULL DEFAULT 0,
 failures integer NOT NULL DEFAULT 0, "notBefore" timestamptz,
 "previewAfter" text, "checkedAt" timestamptz, PRIMARY KEY ("guildLinkId","discordUserId")
 )`,
            { transaction }
        );
        // Preserve the audit trail across unlink and guild removal.
        await context.sequelize.query(
            `CREATE TABLE ${TABLES.ownershipCopies} (
 "fluxerMessageId" text PRIMARY KEY, "guildLinkId" uuid NOT NULL,
 "discordUserId" text NOT NULL, "fluxerUserId" text NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('given','already','refused')),
 "createdAt" timestamptz NOT NULL DEFAULT now()
 )`,
            { transaction }
        );
    });
}
export async function down({ context }: Migration) {
    await context.sequelize.transaction(async (transaction) => {
        await context.dropTable(TABLES.ownershipCopies, { transaction });
        await context.dropTable(TABLES.ownershipJobs, { transaction });
    });
}

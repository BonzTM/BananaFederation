import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES as T } from './schema';

// Count unfinished imports, including active sends. Alert on persistent
// reservations. An in-flight send alone does not prove a delivery failure.
const summary = `SELECT
    (SELECT count(*) FROM ${T.historyMessages} WHERE "fluxerMessageId" IS NULL) AS history,
    (SELECT count(*) FROM ${T.historyJobs} WHERE status='failed') AS failed,
    (SELECT count(*) FROM ${T.threadDeliveries}) AS threads,
    (SELECT count(*) FROM ${T.archiveChannels} WHERE status IN ('failed','forbidden')) AS blocked,
    (SELECT count(*) FROM ${T.archiveFiles} WHERE status IN ('failed','gone')) AS files`;

function count(value: unknown) {
    if (
        typeof value !== 'string' ||
        !/^\d{1,16}$/.test(value) ||
        !Number.isSafeInteger(Number(value))
    )
        throw new Error('Invalid recovery count');
    return Number(value);
}

export async function recoveryCounts(db: Sequelize) {
    if (db.getDialect() !== 'postgres') throw new Error('Expected PostgreSQL');
    return db.transaction({ readOnly: true }, async (transaction) => {
        await db.query("SET LOCAL statement_timeout='3s'", { transaction });
        const [row] = await db.query<Record<string, unknown>>(summary, {
            type: QueryTypes.SELECT,
            transaction,
        });
        if (!row) throw new Error('Missing recovery counts');
        return {
            historyHolds: count(row.history),
            historyFailed: count(row.failed),
            threadHolds: count(row.threads),
            archiveBlocked: count(row.blocked),
            archiveFileProblems: count(row.files),
        };
    });
}

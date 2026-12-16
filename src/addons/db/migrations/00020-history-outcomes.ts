import type { QueryInterface } from 'sequelize';
import { TABLES } from '../schema';

type Migration = { context: QueryInterface };

const table = TABLES.historyMessages;
const constraint = 'history_outcome_unfinished';

// The DDL can commit before validation or Umzug bookkeeping. Resume only
// our own expansion. An unrelated column with the same name must fail.
async function expanded(context: QueryInterface) {
    const [rows] = await context.sequelize.query(
        `SELECT 1 FROM pg_constraint WHERE conrelid=$1::regclass
           AND conname=$2 AND contype='c'
           AND obj_description(oid,'pg_constraint')='00020-history-outcomes'`,
        { bind: [table, constraint] }
    );
    return rows.length === 1;
}

async function expand(context: QueryInterface) {
    const db = context.sequelize;
    await db.transaction(async (transaction) => {
        await db.query(
            `ALTER TABLE ${table}
             ADD COLUMN "attemptId" uuid,
             ADD COLUMN "deliveryOutcome" jsonb,
             ADD CONSTRAINT ${constraint} CHECK (
               "deliveryOutcome" IS NULL OR ("attemptId" IS NOT NULL AND "fluxerMessageId" IS NULL
                 AND jsonb_typeof("deliveryOutcome")='object')) NOT VALID`,
            { transaction }
        );
        await db.query(
            `COMMENT ON CONSTRAINT ${constraint} ON ${table} IS '00020-history-outcomes'`,
            { transaction }
        );
    });
}

// Release ACCESS EXCLUSIVE before scanning old rows. The existing unique
// fluxerMessageId index also covers IS NULL on unfinished reservations.
export async function up({ context }: Migration) {
    if (!(await expanded(context))) await expand(context);
    await context.sequelize.query(
        `ALTER TABLE ${table} VALIDATE CONSTRAINT ${constraint}`
    );
}

export async function down({ context }: Migration) {
    const db = context.sequelize;
    await db.transaction(async (transaction) => {
        await db.query(
            `LOCK TABLE ${TABLES.historyMessages} IN ACCESS EXCLUSIVE MODE`,
            { transaction }
        );
        const [rows] = await db.query(
            `SELECT 1 FROM ${TABLES.historyMessages}
            WHERE "fluxerMessageId" IS NULL LIMIT 1`,
            { transaction }
        );
        if (rows.length)
            throw new Error(
                'Review unfinished history deliveries before rollback'
            );
        await db.query(
            `ALTER TABLE ${TABLES.historyMessages}
            DROP COLUMN "attemptId", DROP COLUMN "deliveryOutcome"`,
            { transaction }
        );
    });
}

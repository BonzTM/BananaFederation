import assert from 'node:assert/strict';
import { type Sequelize } from 'sequelize';
import { createAddonUmzug } from '../../src/addons/db/migrator';
import { TABLES as T } from '../../src/addons/db/schema';
import { PostgresHistoryStore } from '../../src/history/store';
import { inventory } from '../../src/relay-extras/copyReview/store';
import { scanDestination } from '../../src/relay-extras/copyReview/scan';

const scope = {
    kind: 'history' as const,
    discord: '200',
    fluxer: '400',
    after: null,
};
const migration = '00020-history-outcomes';

// Dates, IDs and content are synthetic. CI uses the small fixture by default.
async function legacyRows(db: Sequelize, job: string, rows: number) {
    await db.query(
        `INSERT INTO ${T.historyMessages}
      ("discordMessageId","jobId","discordAuthorId","fluxerMessageId","fluxerTargetId",
       "inThread","webhookId","createdAt","contentHash")
      SELECT (10000000+i)::text,$1,'300',(20000000+i)::text,'400',false,'700',now(),repeat('e',64)
      FROM generate_series(1,$2::integer) AS i`,
        { bind: [job, rows] }
    );
    await db.query(`ANALYZE ${T.historyMessages}; ANALYZE ${T.historyJobs}`);
}

async function review(db: Sequelize) {
    const start = performance.now();
    const page = await inventory(db, scope);
    assert.equal(page.entries.length, 25);
    assert.equal(page.next, '10000025');
    const fetched = performance.now();
    const scan = await scanDestination(db, scope, null, async () => ({
        status: 'found',
        message: [{ id: '20000001', channel_id: '400', webhook_id: '700' }],
    }));
    assert.equal(scan.entries[0].status, 'history');
    return {
        inventoryMs: fetched - start,
        scanMs: performance.now() - fetched,
    };
}

// Bound the exclusive lock interval from submission of ALTER to commit acknowledgement.
// Do not capture statement text or parameters in the diagnostics.
async function upgrade(db: Sequelize) {
    const runner = createAddonUmzug(db);
    const start = performance.now();
    let began = 0,
        alter = 0,
        committed = 0;
    db.addHook('beforeQuery', migration, () => {
        began = performance.now();
    });
    db.addHook('afterQuery', migration, (_options, q) => {
        if (!('sql' in q) || typeof q.sql !== 'string') return;
        if (q.sql.startsWith(`ALTER TABLE ${T.historyMessages}`) && !alter)
            alter = began;
        if (alter && !committed && q.sql.startsWith('COMMIT'))
            committed = performance.now();
    });
    try {
        const applied = await runner.up();
        assert.deepEqual(
            applied.map((m) => m.name),
            [migration]
        );
        assert.ok(alter >= start && committed >= alter);
        return {
            migrationMs: performance.now() - start,
            exclusiveUpperMs: committed - alter,
        };
    } finally {
        db.removeHook('beforeQuery', migration);
        db.removeHook('afterQuery', migration);
    }
}

async function verifyRows(db: Sequelize, rows: number) {
    const [counts] = await db.query(`SELECT count(*)::integer AS total,
        count(*) FILTER (WHERE "attemptId" IS NULL AND "deliveryOutcome" IS NULL AND
        "fluxerMessageId"::integer="discordMessageId"::integer+10000000
        AND "contentHash"=repeat('e',64))::integer AS intact FROM ${T.historyMessages}`);
    assert.deepEqual(counts, [{ total: rows, intact: rows }]);
    assert.deepEqual(await createAddonUmzug(db).up(), []);
    await assert.rejects(
        db.query(`UPDATE ${T.historyMessages} SET "deliveryOutcome"='{}'::jsonb
        WHERE "discordMessageId"='10000001'`),
        /history_outcome_unfinished/
    );
}

export async function rehearse(db: Sequelize, job: string) {
    const rows = process.env.BF_TEST_HISTORY_SCALE === '1' ? 500000 : 100;
    const runner = createAddonUmzug(db);
    await runner.down({ to: migration });
    await legacyRows(db, job, rows);
    await review(db);
    const timings = await upgrade(db);
    await verifyRows(db, rows);
    const store = new PostgresHistoryStore(db);
    const start = performance.now();
    assert.equal(await store.unfinishedMessage(job), null);
    const noHoldMs = performance.now() - start;
    const metrics = await review(db);
    return { rows, ...timings, noHoldMs, ...metrics };
}

// Fail after the DDL transaction commits, before validation and before the
// migration runner can mark this version as applied.
async function interrupt(db: Sequelize) {
    let expanding = false;
    let stop = false;
    db.addHook('afterQuery', migration, (_opts, q) => {
        if (!('sql' in q) || typeof q.sql !== 'string') return;
        if (q.sql.startsWith(`ALTER TABLE ${T.historyMessages}`))
            expanding = true;
        if (expanding && q.sql.startsWith('COMMIT')) stop = true;
    });
    db.addHook('beforeQuery', migration, () => {
        if (stop) throw new Error('simulated startup interruption');
    });
    try {
        await assert.rejects(
            createAddonUmzug(db).up(),
            /simulated startup interruption/
        );
    } finally {
        db.removeHook('beforeQuery', migration);
        db.removeHook('afterQuery', migration);
    }
}

async function checkValidation(db: Sequelize, expected: boolean) {
    const [state] = await db.query(`SELECT convalidated FROM pg_constraint
        WHERE conrelid='${T.historyMessages}'::regclass AND conname='history_outcome_unfinished'`);
    assert.deepEqual(state, [{ convalidated: expected }]);
}

export async function resumeUpgrade(db: Sequelize, job: string) {
    const runner = createAddonUmzug(db);
    await runner.down({ to: migration });
    await db.query(
        `INSERT INTO ${T.historyMessages}
      ("discordMessageId","jobId","discordAuthorId","fluxerMessageId","fluxerTargetId",
       "inThread","webhookId","createdAt") VALUES ('10',$1,'300',null,'400',false,'700',now())`,
        { bind: [job] }
    );
    await interrupt(db);
    await checkValidation(db, false);
    await assert.rejects(
        db.query(`UPDATE ${T.historyMessages} SET "deliveryOutcome"='{}'::jsonb
        WHERE "discordMessageId"='10'`),
        /history_outcome_unfinished/
    );
    await db.transaction(async (transaction) => {
        await db.query(
            `LOCK TABLE ${T.historyMessages} IN ROW EXCLUSIVE MODE NOWAIT`,
            { transaction }
        );
        const applied = await runner.up();
        assert.deepEqual(
            applied.map((m) => m.name),
            [migration]
        );
    });
    await checkValidation(db, true);
    assert.deepEqual(await runner.up(), []);
    const page = await inventory(db, scope);
    assert.equal(page.entries.length, 1);
    assert.equal(page.entries[0].delivery, 'unknown');
    assert.equal(page.entries[0].evidence, undefined);
}

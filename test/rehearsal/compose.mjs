// Runs inside the production image against a new, isolated database.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const load = createRequire(import.meta.url);
assert.equal(process.getuid(), 1000);
assert.equal(fs.existsSync('/run/secrets/admin_password'), false);
assert.equal(fs.existsSync('/run/secrets/bridge_password'), true);
process.env.BF_DISCORD_TOKEN = 'fixture';
process.env.BF_FLUXER_TOKEN = 'fixture';
const db = load('./dist/core/db/sequelize').default;
async function test() {
    const migrations = load('./dist/core/db/migrator');
    assert.equal(db.getDialect(), 'postgres');
    assert.equal(process.env.BF_DB_HOST, 'postgres');
    assert.equal(process.env.BF_DB_NAME, 'bananafederation');
    await migrations.initDatabase();
    assert.deepEqual(await migrations.default.pending(), []);
    const [[row]] = await db.query(
        'SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname=current_user'
    );
    assert.deepEqual(row, {
        rolname: 'bananafederation_user',
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
    });
    const { databaseAvailable } = load('./dist/core/health/RelayHealth');
    assert.equal(await databaseAvailable(db), true);
    const { runModuleMigrations } = load('./dist/core/db/moduleMigrator');
    const applied = await runModuleMigrations(db, {
        info: () => {},
        warn: () => {},
        error: () => {},
    });
    assert.equal(applied.length, Number(process.env.EXPECTED));
    console.log(
        'Validated isolated database role, readiness and migrations',
        applied.length
    );
}
test()
    .then(() => db.close())
    .then(() => process.exit(0))
    .catch((e) => {
        console.error('test error', e.name);
        process.exit(1);
    });

import { SequelizeStorage } from 'umzug';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { modules } from '../../support/platformFakes';

async function failureMessages(
    t: TestContext,
    file: boolean,
    password: string
) {
    const cache = modules(t);
    const dir = mkdtempSync(join(tmpdir(), 'bf-migrator-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (file) writeFileSync(join(dir, 'bananafederation.sqlite'), '');
    cache.replace('../../src/core/config/env', {
        CONFIG_PATH: dir,
        DB_PASS: password,
        DB_NAME: 'fixture',
        DB_USER: 'fixture',
    });
    const { default: db }: typeof import('../../../src/core/db/sequelize') =
        cache.load('../../src/core/db/sequelize');
    t.after(() => db.close());
    const failure = new Error('offline');
    t.mock.method(db, 'authenticate', async () => {
        throw failure;
    });
    const { initDatabase }: typeof import('../../../src/core/db/migrator') =
        cache.load('../../src/core/db/migrator');
    const exit = new Error('exit intercepted');
    t.mock.method(process, 'exit', (code: number) => {
        assert.equal(code, 1);
        throw exit;
    });
    await assert.rejects(initDatabase(), exit);
    const [first, ...extra] = cache.logger.entries.filter(
        (e) => e.level === 'error'
    );
    assert.equal(first.message, 'Unable to initialize database');
    assert.equal(first.meta[1], failure);
    return extra.map((e) => e.message);
}

const sqlite =
    'SQLite data found in the configuration directory (bananafederation.sqlite). PostgreSQL is now required. See docs/installation.md#from-sqlite';
const missing =
    'No database password is set. Set BF_DB_PASS or BF_DB_PASS_FILE.';

it('points to the guide when the SQLite file exists', async (t) => {
    assert.deepEqual(await failureMessages(t, true, 'fixture'), [sqlite]);
});

it('reports only an empty password when the SQLite file is absent', async (t) => {
    assert.deepEqual(await failureMessages(t, false, ''), [missing]);
});

it('reports both SQLite data and an empty password independently', async (t) => {
    assert.deepEqual(await failureMessages(t, true, ''), [sqlite, missing]);
});

it('adds no hints with a password set and no SQLite file', async (t) => {
    assert.deepEqual(await failureMessages(t, false, 'fixture'), []);
});

it('discovers all base migrations from source with production names', async (t) => {
    const cache = modules(t);
    cache.replace('../../src/core/config/env', {
        DB_NAME: 'fixture',
        DB_USER: 'fixture',
    });
    const { default: db }: typeof import('../../../src/core/db/sequelize') =
        cache.load('../../src/core/db/sequelize');
    t.after(() => db.close());
    const { default: runner }: typeof import('../../../src/core/db/migrator') =
        cache.load('../../src/core/db/migrator');
    t.mock.method(SequelizeStorage.prototype, 'executed', async () => []);
    assert.deepEqual(
        (await runner.pending()).map((m) => m.name),
        [
            '00001-baseline.js',
            '00002-add-channel-link-indexes.js',
            '00003-relay-recovery.js',
            '00004-message-link-channel-index.js',
            '00005-webhook-token-pending.js',
        ]
    );
});

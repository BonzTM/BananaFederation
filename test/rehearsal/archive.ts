import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Sequelize } from 'sequelize';
import { SequelizeStorage, Umzug } from 'umzug';
import {
    MODULE_MIGRATION_NAMES,
    runModuleMigrations,
} from '../../src/core/db/moduleMigrator';
import { PostgresArchiveStore } from '../../src/modules/archive/store';
import { DiskFileStore } from '../../src/modules/archive/files';
import { parseRawMessage } from '../../src/modules/archive/parse';
import { PostgresHistoryStore } from '../../src/modules/history/store';
import { createRecordingLogger } from '../support/fakes';
import { attachment, rawMessage } from '../modules/archive/fakes';

const now = new Date('2026-12-15T00:00:00Z');

async function migrate(db: Sequelize) {
    const runner = new Umzug({
        migrations: { glob: 'dist/core/db/migrations/*.js' },
        context: db.getQueryInterface(),
        storage: new SequelizeStorage({ sequelize: db }),
        logger: undefined,
    });
    assert.equal((await runner.up()).length, 4);
    const added = await runModuleMigrations(db, createRecordingLogger());
    assert.ok(added.includes('00020-history-outcomes'));
    assert.deepEqual(added, MODULE_MIGRATION_NAMES);
}

function row(i: number) {
    const message = parseRawMessage(
        rawMessage(String(10 + i), {
            author: { id: i === 3 ? '301' : '300', username: 'fixture' },
            attachments: [attachment(String(20 + i), 4096)],
        })
    );
    assert.ok(message);
    return { message, redacted: false };
}

async function seed(db: Sequelize, root: string) {
    await migrate(db);
    const store = new PostgresArchiveStore(db);
    const disk = new DiskFileStore(
        join(root, 'volume'),
        async (url) =>
            new Response(new Uint8Array(4096).fill(url.endsWith('/22') ? 2 : 1))
    );
    await disk.init();
    await store.ensureChannels(
        [{ channelId: '200', guildId: '100', kind: 'channel', parentId: null }],
        now
    );
    await store.saveMessages('100', [0, 1, 2, 3].map(row), now);
    for (const id of ['20', '21', '22', '23']) {
        const stored = await disk.put('https://fixture.invalid/' + id, (blob) =>
            store.fileStored('attachment', id, blob, now)
        );
        assert.equal(stored.size, 4096);
    }
    await store.advance('200', '13', 4, now);
    await store.caughtUp('200', now);
    await new PostgresHistoryStore(db).setOptOut('301', true, now);
    // Redaction loses one reference but the shared bytes must survive.
    assert.deepEqual(await store.redactOptedOut(100), []);
}

async function append(db: Sequelize, root: string) {
    const store = new PostgresArchiveStore(db);
    const disk = new DiskFileStore(
        join(root, 'volume'),
        async () => new Response(new Uint8Array(4096).fill(3))
    );
    await store.saveMessages('100', [row(4)], now);
    await disk.put('https://fixture.invalid/24', (blob) =>
        store.fileStored('attachment', '24', blob, now)
    );
    await store.advance('200', '14', 1, now);
}

async function check(db: Sequelize) {
    const store = new PostgresArchiveStore(db);
    const [state] = await store.channels('100', ['200']);
    assert.equal(state?.afterId, '14');
    assert.equal(state?.status, 'current');
    assert.equal(await new PostgresHistoryStore(db).isOptedOut('301'), true);
    const [rows] = await db.query(
        `SELECT "messageId" FROM addon_archive_messages WHERE redacted AND raw IS NULL`
    );
    assert.deepEqual(rows, [{ messageId: '13' }]);
}

async function main() {
    const [, , op, root] = process.argv;
    assert.match(root, /^\/tmp\/bananafederation-restore\.[a-zA-Z0-9]{8}$/);
    assert.ok(op === 'seed' || op === 'check' || op === 'append');
    const db = new Sequelize('bananafederation_test_restore', 'postgres', '', {
        host: join(root, op === 'check' ? 'check' : 'seed'),
        dialect: 'postgres',
        logging: false,
        dialectOptions: {
            connectionTimeoutMillis: 5000,
            statement_timeout: 15000,
            lock_timeout: 2000,
            options:
                op === 'check' ? '-c default_transaction_read_only=on' : '',
        },
    });
    try {
        if (op === 'seed') await seed(db, root);
        else if (op === 'append') await append(db, root);
        else await check(db);
    } finally {
        await db.close();
    }
}
void main().catch((error) => {
    console.error('Archive fixture failed', error.name);
    process.exitCode = 1;
});

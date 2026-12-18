import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type { Sequelize } from 'sequelize';
import { ArchiveAuditStore } from '../../src/modules/archive/auditStore';
import { DiskFileStore } from '../../src/modules/archive/files';
import { verifyArchive } from '../../src/modules/archive/verify';
import { parseRawMessage } from '../../src/modules/archive/parse';
import { openReviewDatabase } from '../../src/tools/reviewDatabase';
import type { PostgresArchiveStore } from '../../src/modules/archive/store';
import { rawMessage, attachment } from '../modules/archive/fakes';
import { TABLES } from '../../src/core/db/schema';

const now = new Date('2026-11-26T12:00:00Z');
type Fixture = { store: PostgresArchiveStore; db: Sequelize };

function row(id: string, files: string[], edited: string | null = null) {
    const message = parseRawMessage(
        rawMessage(id, {
            attachments: files.map((key) => attachment(key, 5)),
            edited_timestamp: edited,
            content: 'private message fixture',
        })
    );
    assert.ok(message);
    return { message, redacted: false };
}

async function volume(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), 'archive-integrity-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = new DiskFileStore(root, async () => new Response('hello'));
    await files.init();
    return { root, files };
}

export function archiveAuditCases(get: () => Fixture, database: string) {
    it('matches distinct on-disk bytes to all stored rows in a read-only session', async (t) => {
        const { store } = get();
        const { root, files } = await volume(t);
        const rows = [row('11', ['21']), row('12', ['22'])];
        await store.saveMessages('100', rows, now);
        const stored = await files.put('test');
        for (const id of ['21', '22'])
            await store.fileStored('attachment', id, stored, now);
        const url = new URL(process.env.BF_TEST_POSTGRES_URL!);
        const db = openReviewDatabase({
            BF_DB_DIALECT: 'postgres',
            BF_DB_HOST: url.hostname,
            BF_DB_PORT: url.port || '5432',
            BF_DB_NAME: database,
            BF_DB_USER: decodeURIComponent(url.username),
            BF_DB_PASS: decodeURIComponent(url.password) || 'fixture',
        });
        try {
            const report = await verifyArchive(root, new ArchiveAuditStore(db));
            assert.equal(report.ok, true);
            assert.equal(report.stored, 2);
            assert.equal(report.files.verified, 1);
            assert.doesNotMatch(
                JSON.stringify(report),
                /private|cdn|hello|alice/
            );
        } finally {
            await db.close();
        }
    });

    it('reports retention problems, malformed hashes and missing references without reading private payloads into the report', async (t) => {
        const { store, db } = get();
        const { root } = await volume(t);
        const original = row('11', ['21', '22']);
        await store.saveMessages('100', [original], now);
        await store.fileStored(
            'attachment',
            '21',
            { sha256: 'invalid', size: 4 },
            now
        );
        // Simulate a pre-upgrade fixture where only the message changed.
        await db.query(
            `UPDATE ${TABLES.archiveMessages} SET raw=$1::jsonb WHERE "messageId"='11'`,
            { bind: [JSON.stringify(row('11', ['21', '23']).message.json)] }
        );
        await db.query(
            `INSERT INTO ${TABLES.historyOptOuts} ("discordUserId","createdAt") VALUES ('300',now())`
        );
        const report = await verifyArchive(root, new ArchiveAuditStore(db));
        assert.equal(report.ok, false);
        assert.deepEqual(report.issues, {
            pending: 1,
            failed: 0,
            gone: 0,
            invalidFiles: 1,
            staleAttachments: 1,
            privacyConflicts: 1,
            invalidMessages: 0,
            missingReferences: 1,
            attachmentSizeConflicts: 1,
        });
    });

    it('reconciles a changed attachment list and refuses stale references or late downloads', async () => {
        const { store, db } = get();
        const original = row('11', ['21', '22']);
        await store.saveMessages('100', [original], now);
        const old = { sha256: 'a'.repeat(64), size: 5 };
        await store.fileStored('attachment', '21', old, now);
        const current = row('11', ['22', '23'], '2026-11-26T10:00:00Z');
        assert.deepEqual(await store.updateMessage('100', current, now), [
            old.sha256,
        ]);
        assert.deepEqual(await store.saveMessages('100', [original], now), {
            kept: [],
            hashes: [],
        });
        assert.equal(await store.fileWanted('attachment', '21'), false);
        assert.equal(
            await store.fileStored('attachment', '21', old, now),
            false
        );
        assert.equal(await store.fileWanted('attachment', '23'), true);
        await store.updateMessage(
            '100',
            row('11', [], '2026-11-25T11:30:00Z'),
            now
        );
        const report = await new ArchiveAuditStore(db).counts('');
        assert.equal(report.pending, 2);
        assert.equal(report.missingReferences, 0);
        assert.equal(report.staleAttachments, 0);
    });

    it('rolls back the page and edit if an attachment belongs to another message', async () => {
        const { store, db } = get();
        await store.saveMessages(
            '100',
            [row('11', ['21']), row('12', ['22'])],
            now
        );
        const conflict = row('11', ['22'], '2026-11-26T11:00:00Z');
        await assert.rejects(
            store.updateMessage('100', conflict, now),
            /Conflicting/
        );
        await assert.rejects(
            store.saveMessages('100', [conflict, row('13', ['23'])], now),
            /Conflicting/
        );
        assert.equal(await store.hasMessage('13'), false);
        assert.equal(await store.fileWanted('attachment', '21'), true);
        assert.equal(await store.fileWanted('attachment', '23'), false);
        const counts = await new ArchiveAuditStore(db).counts('');
        assert.equal(counts.staleAttachments, 0);
        assert.equal(counts.missingReferences, 0);
    });

    it('rechecks opt-outs, scope and removed attachments on a replayed page', async () => {
        const { store, db } = get();
        await store.saveMessages('100', [row('11', ['21'])], now);
        const before = { sha256: 'b'.repeat(64), size: 5 };
        await store.fileStored('attachment', '21', before, now);
        const changed = row('11', ['22']);
        await assert.rejects(
            store.saveMessages('101', [changed], now),
            /Conflicting archive message owner/
        );
        assert.equal(await store.fileWanted('attachment', '22'), false);
        assert.deepEqual(
            (await store.saveMessages('100', [changed], now)).hashes,
            [before.sha256]
        );
        await db.query(
            `INSERT INTO ${TABLES.historyOptOuts} ("discordUserId","createdAt") VALUES ('300',now())`
        );
        assert.deepEqual(
            (await store.saveMessages('100', [changed], now)).kept,
            []
        );
        assert.equal(await store.hasMessage('11'), false);
        assert.equal(await store.fileWanted('attachment', '22'), false);
        assert.equal(
            (await new ArchiveAuditStore(db).counts('')).privacyConflicts,
            0
        );
    });

    it('keeps shared sticker references after removing the message that first carried them', async (t) => {
        const { store, db } = get();
        const { root, files } = await volume(t);
        const message = parseRawMessage(
            rawMessage('11', {
                sticker_items: [{ id: '31', name: 's', format_type: 1 }],
            })
        );
        assert.ok(message);
        await store.saveMessages('100', [{ message, redacted: false }], now);
        await store.fileStored('sticker', '31', await files.put('test'), now);
        assert.deepEqual(await store.deleteMessage('11'), []);
        const report = await verifyArchive(root, new ArchiveAuditStore(db));
        assert.equal(report.ok, true);
        assert.equal(report.files.verified, 1);
    });
}

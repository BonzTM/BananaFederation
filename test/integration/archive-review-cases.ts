import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Sequelize } from 'sequelize';
import { createModuleUmzug } from '../../src/core/db/moduleMigrator';
import { TABLES } from '../../src/core/db/schema';
import { ArchiveReview } from '../../src/modules/archive/review';
import { ArchiveReviewStore } from '../../src/modules/archive/reviewStore';
import { completeMessage } from '../../src/modules/archive/parse';
import type { PostgresArchiveStore } from '../../src/modules/archive/store';
import { KeyedQueue } from '../../src/core/util/keyedQueue';
import { attachment, progress, rawMessage } from '../modules/archive/fakes';
import { createRecordingLogger } from '../support/fakes';

const now = new Date('2026-12-15T12:00:00Z');
const target = progress({ kind: 'thread', parentId: '199' });
type Fixture = { db: Sequelize; store: PostgresArchiveStore };

function message(id: string, file?: string, edited = false) {
    const m = completeMessage(
        rawMessage(id, {
            content: edited ? 'edited' : 'initial',
            edited_timestamp: edited ? now.toISOString() : null,
            attachments: file ? [attachment(file)] : [],
        })
    );
    assert.ok(m);
    return m;
}

async function start({ db, store }: Fixture, through = '102') {
    await store.ensureChannels([target], now);
    await store.advance('200', through, 3, now);
    await store.caughtUp('200', now);
    const catalog = new ArchiveReviewStore(db);
    const r = await catalog.due([target], now);
    assert.ok(r);
    return { catalog, r };
}

async function seed(store: PostgresArchiveStore) {
    const messages = [
        message('9', '30'),
        message('10', '31'),
        message('102', '32'),
    ];
    await store.saveMessages(
        '100',
        messages.map((message) => ({ message, redacted: false })),
        now
    );
    const blob = { sha256: 'b'.repeat(64), size: 10 };
    for (const id of ['30', '31'])
        await store.fileStored('attachment', id, blob, now);
    await store.fileGone('attachment', '32', now);
    return blob;
}

function registerRestore(get: () => Fixture) {
    it('merges a historical gap, confirmed deletion, edited file and formerly unavailable file with no change to the walk', async () => {
        const { db, store } = get();
        const { catalog, r } = await start({ db, store });
        const blob = await seed(store);
        assert.deepEqual(await catalog.local(r), ['9', '10', '102']);
        const removed: string[] = [];
        const review = new ArchiveReview({
            catalog,
            store,
            queue: new KeyedQueue(),
            now: () => now,
            logger: createRecordingLogger(),
            files: {
                remove: async (hash) => {
                    removed.push(hash);
                },
            },
            source: {
                page: async () => [
                    message('103').json,
                    message('102', '32').json,
                    message('11').json,
                    message('9', '33', true).json,
                ],
                message: async (c, id) => {
                    assert.deepEqual([c, id], ['200', '10']);
                    return null;
                },
            },
        });
        assert.equal(
            await review.run([target], now.getTime() + 30000, async () => true),
            false
        );
        assert.equal(await store.hasMessage('10'), false);
        assert.equal(await store.hasMessage('11'), true);
        assert.equal(await store.hasMessage('103'), false);
        assert.deepEqual(removed, [blob.sha256]);
        assert.equal(await store.fileWanted('attachment', '32'), true);
        assert.equal(await store.fileWanted('attachment', '33'), true);
        assert.deepEqual(
            await db.query(
                `SELECT raw->>'content' AS text FROM ${TABLES.archiveMessages} WHERE "messageId"='9'`,
                { type: 'SELECT' }
            ),
            [{ text: 'edited' }]
        );
        const [channel] = await store.channels('100', ['200']);
        assert.deepEqual(
            [channel.afterId, channel.messages, channel.status],
            ['102', 3, 'current']
        );
        assert.equal(await catalog.due([target], now), null);
        assert.equal(
            (await catalog.due([target], new Date(now.getTime() + 86400000)))
                ?.after,
            '0'
        );
    });
}

export function archiveReviewCases(get: () => Fixture) {
    registerRestore(get);
    registerFileCases(get);
    it('retains the archive and ordinary cursor across review migration down and up', async () => {
        const { db, store } = get();
        const { catalog, r } = await start({ db, store });
        await seed(store);
        await store.commitReview(
            r,
            { next: '9', messages: [message('9', '30')], removed: [] },
            now
        );
        const migration = createModuleUmzug(db);
        const before = await store.totals();
        const [removed] = await migration.down({
            migrations: ['00019-archive-review'],
        });
        assert.equal(removed.name, '00019-archive-review');
        assert.deepEqual(await store.totals(), before);
        await migration.up();
        assert.deepEqual(await catalog.due([target], now), r);
        assert.deepEqual(await store.totals(), before);
        const [row] = await store.channels('100', ['200']);
        assert.equal(row.afterId, '102');
    });
    it('walks the requested inventory beyond the former 2000-channel cutoff', async () => {
        const { store } = get();
        const threads = Array.from({ length: 2005 }, (_, i) => ({
            ...target,
            channelId: String(i + 1000),
        }));
        const ids = threads.map((t) => t.channelId);
        await store.ensureChannels(threads, now);
        const rows = await store.channels('100', ids);
        assert.equal(rows.length, threads.length);
        assert.ok(rows.some((t) => t.channelId === '3004'));
        assert.deepEqual(await store.channels('101', ids), []);
        await store.advance('3004', '102', 1, now);
        await store.ensureChannels(
            [{ ...threads[2004], parentId: '210' }],
            now
        );
        const [last] = await store.channels('100', ['3004']);
        assert.deepEqual([last.afterId, last.parentId], ['102', '210']);
    });
    it('resumes at a durable checkpoint with a fixed upper bound and rejects a stale writer', async () => {
        const { db, store } = get();
        const { catalog, r } = await start({ db, store });
        const page = { next: '9', messages: [message('9')], removed: [] };
        await store.commitReview(r, page, now);
        await store.advance('200', '105', 1, now);
        await assert.rejects(store.commitReview(r, page, now), /Stale review/);
        const resumed = await new ArchiveReviewStore(db).due([target], now);
        assert.deepEqual(resumed, { ...r, after: '9', through: '102' });
        assert.equal(
            await catalog.due([{ ...target, guildId: '999' }], now),
            null
        );
        await catalog.defer(resumed, now, true);
        assert.equal(await catalog.due([target], now), null);
        assert.equal(
            (await catalog.due([target], new Date(now.getTime() + 60_000)))
                ?.failures,
            1
        );
    });

    it('preserves content when an unchanged revision suddenly appears empty', async () => {
        const { db, store } = get();
        const { catalog, r } = await start({ db, store });
        await seed(store);
        const empty = completeMessage(rawMessage('9', { content: '' }));
        assert.ok(empty);
        await assert.rejects(
            store.commitReview(
                r,
                { next: '10', messages: [empty], removed: ['10'] },
                now
            ),
            /Unconfirmed/
        );
        assert.deepEqual(await catalog.due([target], now), r);
        assert.equal(await store.hasMessage('10'), true);
        assert.equal((await store.totals()).stored, 2);
    });

    it('rolls back the checkpoint, removals and writes together on conflicting ownership', async () => {
        const { db, store } = get();
        const { catalog, r } = await start({ db, store });
        await seed(store);
        await assert.rejects(
            store.commitReview(
                r,
                {
                    next: '102',
                    messages: [message('9', '32', true)],
                    removed: ['10'],
                },
                now
            ),
            /Conflicting/
        );
        assert.deepEqual(await catalog.due([target], now), r);
        assert.equal(await store.hasMessage('10'), true);
        assert.equal(await store.hasMessage('9'), true);
        assert.equal((await store.totals()).stored, 2);
    });

    it('does not restore a redacted message or retry opted-out attachments', async () => {
        const { db, store } = get();
        const { catalog, r } = await start({ db, store });
        await seed(store);
        await store.saveMessages(
            '100',
            [{ message: message('11', '40'), redacted: false }],
            now
        );
        const later = new Date(now.getTime() + 86400000);
        assert.equal((await store.filesToRetry(5, later, ['200'])).length, 1);
        await db.query(
            `INSERT INTO ${TABLES.historyOptOuts} ("discordUserId","createdAt") VALUES ('300',now())`
        );
        await store.commitReview(
            r,
            { next: '9', messages: [message('9', '30')], removed: [] },
            now
        );
        assert.equal(await store.hasMessage('9'), false);
        assert.deepEqual(await catalog.local(r), ['10', '11', '102']);
        assert.deepEqual(
            await store.filesToRetry(5, new Date(now.getTime() + 86400000), [
                '200',
            ]),
            []
        );
        assert.equal((await store.totals()).stored, 1);
    });
}

function registerFileCases(get: () => Fixture) {
    it('keeps the retry ceiling across identical historical replays', async () => {
        const { store } = get();
        const row = { message: message('11', '40'), redacted: false };
        await store.saveMessages('100', [row], now);
        for (let attempt = 0; attempt < 5; attempt++) {
            assert.equal(await store.fileWanted('attachment', '40'), true);
            await store.fileGone('attachment', '40', now);
            await store.saveMessages('100', [row], now);
        }
        assert.equal(await store.fileWanted('attachment', '40'), false);
    });

    it('repairs a shared sticker retry after the original message disappeared', async () => {
        const { store } = get();
        function sticker(id: string) {
            const m = completeMessage(
                rawMessage(id, {
                    sticker_items: [{ id: '40', name: 's', format_type: 1 }],
                })
            );
            assert.ok(m);
            return { message: m, redacted: false };
        }
        await store.saveMessages('100', [sticker('11'), sticker('12')], now);
        await store.deleteMessage('11');
        await store.saveMessages('100', [sticker('12')], now);
        const due = await store.filesToRetry(
            5,
            new Date(now.getTime() + 86400000),
            ['200']
        );
        assert.deepEqual(due, [
            {
                kind: 'sticker',
                sourceId: '40',
                messageId: '12',
                channelId: '200',
            },
        ]);
    });
}

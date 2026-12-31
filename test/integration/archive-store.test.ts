import { archiveReviewCases } from './archive-review-cases';
import { archiveAuditCases } from './archive-audit-cases';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { DataTypes, Sequelize } from 'sequelize';
import { runModuleMigrations } from '../../src/core/db/moduleMigrator';
import { TABLES } from '../../src/core/db/schema';
import { parseRawMessage } from '../../src/modules/archive/parse';
import {
    FILE_RETRY_MS,
    MAX_CHANNEL_FAILURES,
    PostgresArchiveStore,
} from '../../src/modules/archive/store';
import type { FileRef, RawMessage } from '../../src/modules/archive/types';
import { KeyedQueue } from '../../src/core/util/keyedQueue';
import { liveWalk } from '../../src/modules/archive/liveArchive';
import { ArchiveWalker } from '../../src/modules/archive/walker';
import { createRecordingLogger } from '../support/fakes';
import { attachment, rawMessage } from '../modules/archive/fakes';

/** The archive tables (migration 00015) and their queries, on Postgres. */
const url = process.env.BF_TEST_POSTGRES_URL;
const DATABASE = 'bananafederation_test_archive';
const NOW = new Date('2026-11-26T12:00:00Z');
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function databaseUrl(base: string, name: string): string {
    const parsed = new URL(base);
    parsed.pathname = `/${name}`;
    return parsed.toString();
}

function message(id: string, fields: Record<string, unknown> = {}): RawMessage {
    const parsed = parseRawMessage(rawMessage(id, fields));
    assert.ok(parsed);
    return parsed;
}

const file = (sourceId: string, messageId: string): FileRef => ({
    kind: 'attachment',
    sourceId,
    messageId,
    filename: `${sourceId}.png`,
    size: 10,
    contentType: 'image/png',
    url: `https://cdn/${sourceId}`,
});

describe('archive tables on Postgres', { skip: !url }, () => {
    let db: Sequelize;
    let store: PostgresArchiveStore;

    before(async () => {
        const admin = new Sequelize(url ?? '', { logging: false });
        await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
        await admin.query(`CREATE DATABASE ${DATABASE}`);
        await admin.close();
        db = new Sequelize(databaseUrl(url ?? '', DATABASE), {
            logging: false,
        });
        await db.getQueryInterface().createTable('guild_links', {
            id: { type: DataTypes.UUID, primaryKey: true },
            createdAt: { type: DataTypes.DATE, allowNull: false },
        });
        await runModuleMigrations(db, createRecordingLogger());
        store = new PostgresArchiveStore(db);
    });

    beforeEach(async () => {
        await db.query(
            `TRUNCATE ${TABLES.archiveChannels}, ${TABLES.archiveMessages}, ${TABLES.archiveMembers}, ${TABLES.archiveFiles}, ${TABLES.historyOptOuts}`
        );
    });

    after(() => db.close());
    it('archives a new thread from its first message and resumes at the cursor', async () => {
        const asked: string[] = [];
        const pages: Record<string, unknown[]> = {
            '0': [rawMessage('11')],
            '11': [rawMessage('12')],
        };
        const walker = new ArchiveWalker({
            queue: new KeyedQueue(),
            store,
            source: {
                page: async (_channel, after) => {
                    asked.push(after);
                    return pages[after] ?? [];
                },
            },
            files: { remove: async () => assert.fail() },
            members: { refresh: async () => {} },
            fetcher: { fetch: async () => assert.fail() },
            logger: createRecordingLogger(),
            now: () => NOW,
        });
        const walk = liveWalk({
            store,
            walker,
            walks: new KeyedQueue(),
            listGuildLinks: async () => [
                { id: 'l', discordGuildId: '100', fluxerGuildId: 'f' },
            ],
            now: () => NOW,
        });
        const target = {
            channelId: '200',
            guildId: '100',
            kind: 'thread' as const,
            parentId: '199',
        };
        await walk(target);
        await walk(target);
        assert.deepEqual(asked, ['0', '11']);
        const [saved] = await store.channels('100', ['200']);
        assert.equal(saved?.status, 'current');
        assert.equal(saved?.afterId, '12');
        const rows = await db.query(
            `SELECT "messageId" FROM ${TABLES.archiveMessages} ORDER BY 1`,
            { type: 'SELECT' }
        );
        assert.deepEqual(rows, [{ messageId: '11' }, { messageId: '12' }]);
    });
    archiveAuditCases(() => ({ db, store }), DATABASE);
    archiveReviewCases(() => ({ db, store }));

    it('adds channels once, records progress, and stops after repeated failures', async () => {
        const target = {
            channelId: '200',
            guildId: '100',
            kind: 'channel' as const,
            parentId: null,
        };
        await store.ensureChannels([target], NOW);
        await store.advance('200', '15', 3, NOW);
        await store.ensureChannels([target], NOW);
        let [row] = await store.channels('100', ['200']);
        assert.deepEqual(
            [row?.afterId, row?.messages, row?.status],
            ['15', 3, 'walking']
        );
        await store.caughtUp('200', NOW);
        await store.advance('200', '16', 1, NOW);
        [row] = await store.channels('100', ['200']);
        assert.deepEqual(
            [row?.status, row?.walkedAt?.toISOString()],
            ['current', NOW.toISOString()]
        );
        for (let i = 0; i < MAX_CHANNEL_FAILURES; i++) {
            await store.failed('200', 'down', NOW);
        }
        [row] = await store.channels('100', ['200']);
        assert.equal(row?.status, 'failed');
    });

    it('stores messages, replaces them on edit, and keeps none of a redacted author', async () => {
        await store.saveMessages(
            '100',
            [{ message: message('11'), redacted: false }],
            NOW
        );
        const edited = message('11', {
            content: 'edited',
            edited_timestamp: '2026-11-26T11:00:00+00:00',
        });
        await store.saveMessages(
            '100',
            [{ message: edited, redacted: false }],
            NOW
        );
        await store.saveMessages(
            '100',
            [{ message: message('12'), redacted: true }],
            NOW
        );
        const rows = await db.query(
            `SELECT "messageId", raw->>'content' AS content, redacted FROM ${TABLES.archiveMessages} ORDER BY 1`,
            { type: 'SELECT' }
        );
        assert.deepEqual(rows, [
            { messageId: '11', content: 'edited', redacted: false },
            { messageId: '12', content: null, redacted: true },
        ]);
        assert.equal(await store.hasMessage('11'), true);
        assert.equal(await store.hasMessage('12'), false);
    });

    it('cannot revive a deleted or redacted row from a late edit', async () => {
        const row = { message: message('11'), redacted: false };
        await store.saveMessages('100', [row], NOW);
        await store.deleteMessage('11');
        await store.updateMessage('100', row, NOW);
        assert.equal((await store.totals()).messages, 0);
        await store.saveMessages('100', [{ ...row, redacted: true }], NOW);
        await store.updateMessage('100', row, NOW);
        assert.equal(await store.hasMessage('11'), false);
    });

    it('keeps file references beyond the former 500 row cutoff', async () => {
        const refs = Array.from({ length: 501 }, (_, i) =>
            file(String(i + 1), String(1000 + Math.floor(i / 10)))
        );
        const rows = Array.from({ length: 51 }, (_, i) => ({
            message: message(String(1000 + i), {
                attachments: refs
                    .slice(i * 10, i * 10 + 10)
                    .map((f) => attachment(f.sourceId)),
            }),
            redacted: false,
        }));
        await store.saveMessages('100', rows, NOW);
        assert.equal(await store.fileWanted('attachment', '501'), true);
    });

    it('tracks files, retries due ones, and holds them for space', async () => {
        await store.saveMessages(
            '100',
            [
                {
                    message: message('11', {
                        attachments: [attachment('20'), attachment('21')],
                    }),
                    redacted: false,
                },
            ],
            NOW
        );
        await store.fileStored(
            'attachment',
            '20',
            { sha256: SHA_A, size: 5 },
            NOW
        );
        assert.equal(await store.fileWanted('attachment', '20'), false);
        assert.equal(await store.fileWanted('attachment', '21'), true);
        await store.fileFailed('attachment', '21', NOW);
        assert.deepEqual(await store.filesToRetry(10, NOW, ['200']), []);
        const later = new Date(NOW.getTime() + FILE_RETRY_MS + 1);
        assert.deepEqual(await store.filesToRetry(10, later, ['999']), []);
        assert.deepEqual(await store.filesToRetry(10, later, ['200']), [
            {
                kind: 'attachment',
                sourceId: '21',
                messageId: '11',
                channelId: '200',
            },
        ]);
        await store.fileHeld('attachment', '21', later);
        assert.deepEqual(await store.filesToRetry(10, later, ['200']), []);
        const totals = await store.totals();
        assert.deepEqual(
            [totals.messages, totals.stored, totals.pending, totals.bytes],
            [1, 1, 1, 5]
        );
    });

    it('deletes a message and returns only bytes nothing else uses', async () => {
        for (const id of ['11', '12']) {
            await store.saveMessages(
                '100',
                [
                    {
                        message: message(id, {
                            attachments:
                                id === '11'
                                    ? [attachment('211'), attachment('212')]
                                    : [attachment('213')],
                        }),
                        redacted: false,
                    },
                ],
                NOW
            );
        }
        await store.fileStored(
            'attachment',
            '211',
            { sha256: SHA_A, size: 1 },
            NOW
        );
        await store.fileStored(
            'attachment',
            '212',
            { sha256: SHA_B, size: 1 },
            NOW
        );
        await store.fileStored(
            'attachment',
            '213',
            { sha256: SHA_A, size: 1 },
            NOW
        );
        assert.deepEqual(await store.deleteMessage('11'), [SHA_B]);
        assert.equal(await store.hasMessage('11'), false);
        assert.deepEqual(await store.deleteMessage('12'), [SHA_A]);
    });

    it('redacts authors who opted out, with their files', async () => {
        await store.saveMessages(
            '100',
            [
                {
                    message: message('11', {
                        attachments: [attachment('20'), attachment('21')],
                    }),
                    redacted: false,
                },
            ],
            NOW
        );
        await store.fileStored(
            'attachment',
            '20',
            { sha256: SHA_A, size: 1 },
            NOW
        );
        assert.deepEqual(await store.optedOut(['300', '301']), new Set());
        await db.query(
            `INSERT INTO ${TABLES.historyOptOuts} ("discordUserId", "createdAt") VALUES ('300', now())`
        );
        assert.deepEqual(
            await store.optedOut(['300', '301']),
            new Set(['300'])
        );
        const removed = await store.updateMessage(
            '100',
            { message: message('11'), redacted: true },
            NOW
        );
        assert.equal(await store.hasMessage('11'), false);
        assert.deepEqual(removed, [SHA_A]);
        assert.equal(await store.hasMessage('11'), false);
        assert.deepEqual(await store.redactOptedOut(100), []);
    });

    it('keeps the latest member snapshot', async () => {
        const member = {
            guildId: '100',
            userId: '300',
            username: 'ravenstryker',
            globalName: 'RavenStryker',
            nick: 'Jake',
            avatar: null,
            serverAvatar: null,
            inGuild: true,
        };
        await store.saveMember(member, NOW);
        const later = new Date(NOW.getTime() + 1000);
        await store.saveMember(
            { ...member, nick: null, inGuild: false },
            later
        );
        const seen = await store.membersSeen('100', ['300', '301']);
        assert.deepEqual([...seen.entries()], [['300', later]]);
        const rows = await db.query(
            `SELECT nick, "inGuild" FROM ${TABLES.archiveMembers}`,
            { type: 'SELECT' }
        );
        assert.deepEqual(rows, [{ nick: null, inGuild: false }]);
    });
});

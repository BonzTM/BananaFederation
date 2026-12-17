import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Events } from 'discord.js';
import { listenToArchiveEdits } from '../../../src/modules/archive/events';
import { it } from 'node:test';
import { DiscordAPIError, RESTJSONErrorCodes, type Client } from 'discord.js';
import { ArchiveReview } from '../../../src/modules/archive/review';
import type { ReviewedPage } from '../../../src/modules/archive/reviewStore';
import { discordArchiveSource } from '../../../src/modules/archive/source';
import type { ArchiveSource } from '../../../src/modules/archive/types';
import { KeyedQueue } from '../../../src/core/util/keyedQueue';
import { createRecordingLogger } from '../../support/fakes';
import { rawMessage, progress } from './fakes';

const now = new Date('2026-12-15T12:00:00Z');
const range = {
    guildId: '100',
    channelId: '200',
    after: '8',
    through: '200',
    failures: 0,
};

function fixture(
    local: string[],
    source: Pick<ArchiveSource, 'page' | 'message'>
) {
    const committed: ReviewedPage[] = [];
    const deferred: boolean[] = [];
    const logger = createRecordingLogger();
    const review = new ArchiveReview({
        now: () => now,
        logger,
        queue: new KeyedQueue(),
        source,
        catalog: {
            due: async () => range,
            local: async () => local,
            defer: async (_r, _now, retry) => {
                deferred.push(retry);
            },
        },
        store: {
            commitReview: async (_r, page) => {
                committed.push(page);
                return { hashes: [], deleted: page.removed.length };
            },
        },
        files: { remove: async () => assert.fail() },
    });
    const run = (held = async () => true) =>
        review.run([progress()], now.getTime() + 30_000, held);
    return { run, committed, deferred, logger };
}

it('looks up at most five omissions and stops before the next unverified ID', async () => {
    const ids = ['9', '10', '11', '12', '13', '14', '150'];
    const asked: string[] = [];
    const f = fixture(ids, {
        page: async () => [rawMessage('150')],
        message: async (_c, id, signal) => {
            assert.ok(signal);
            asked.push(id);
            return id === '10' ? rawMessage(id) : null;
        },
    });
    assert.equal(await f.run(), true);
    assert.deepEqual(asked, ids.slice(0, 5));
    assert.deepEqual(f.committed[0].removed, ['9', '11', '12', '13']);
    assert.deepEqual(
        f.committed[0].messages.map((m) => m.id),
        ['10']
    );
    assert.equal(f.committed[0].next, '13');
});

it('never crosses a short page or includes creates beyond the frozen range', async () => {
    const f = fixture(['11', '13'], {
        page: async () => [rawMessage('11'), rawMessage('10')],
        message: async () => assert.fail(),
    });
    await f.run();
    assert.equal(f.committed[0].next, '11');
    const tail = fixture([], {
        page: async () => [rawMessage('201')],
        message: async () => assert.fail(),
    });
    assert.equal(await tail.run(), false);
    assert.deepEqual(tail.committed, [
        { next: '200', removed: [], messages: [] },
    ]);
});

it('holds all changes on invalid replies, denied reads or an interrupted lease', async () => {
    for (const reply of [
        rawMessage('99'),
        rawMessage('10', { channel_id: '201' }),
        {},
        new Error('private URL'),
    ]) {
        const f = fixture(['9', '10'], {
            page: async () => [],
            message: async (_c, id) => {
                if (id === '9') return null;
                if (reply instanceof Error) throw reply;
                return reply;
            },
        });
        assert.equal(await f.run(), false);
        assert.deepEqual(f.committed, []);
        assert.deepEqual(f.deferred, [false]);
        assert.doesNotMatch(JSON.stringify(f.logger.entries), /private URL/);
    }
    let lease = true;
    const f = fixture([], {
        page: async () => {
            lease = false;
            return [rawMessage('10')];
        },
        message: async () => assert.fail(),
    });
    await f.run(async () => lease);
    assert.deepEqual(f.committed, []);
    assert.deepEqual(f.deferred, []);
});

it('defers a transient failure without advancing any messages', async () => {
    const f = fixture([], {
        page: async () => {
            throw Object.assign(new Error(), { status: 503 });
        },
        message: async () => assert.fail(),
    });
    await f.run();
    assert.deepEqual(f.committed, []);
    assert.deepEqual(f.deferred, [true]);
});

it('accepts only Discord Unknown Message with HTTP 404 as proof of deletion', async () => {
    const api = (code: number, status: number) =>
        new DiscordAPIError(
            { code, message: 'fixture' },
            code,
            status,
            'GET',
            '/channels/200/messages/10',
            {}
        );
    const client = (error: unknown) =>
        discordArchiveSource({
            rest: {
                get: async () => {
                    if (error) throw error;
                    return null;
                },
            },
        } as unknown as Client);
    const gone = RESTJSONErrorCodes.UnknownMessage;
    assert.equal(await client(api(gone, 404)).message('200', '10'), null);
    for (const err of [
        null,
        api(gone, 403),
        api(RESTJSONErrorCodes.UnknownChannel, 404),
        { status: 404, code: gone },
    ]) {
        await assert.rejects(client(err).message('200', '10'));
    }
});

it('blocks live edits in excluded or unresolved threads and still honors a deletion', async () => {
    const client = new EventEmitter();
    const calls: string[] = [];
    const pending: Promise<void>[] = [];
    const stop = listenToArchiveEdits(
        client as unknown as Client,
        {
            edited: async (_g, _c, id) => {
                calls.push('edit ' + id);
            },
            deleted: async (id) => {
                calls.push('delete ' + id);
            },
        },
        new KeyedQueue(),
        new Set(['500', '600', '700']),
        (_task, fn) =>
            (...args) => {
                pending.push(Promise.resolve(fn(...args)));
            }
    );
    const update = (id: string, parentId: string, category: string | null) => {
        const channel = {
            parentId,
            isThread: () => true,
            parent: category ? { parentId: category } : null,
        };
        client.emit(Events.MessageUpdate, null, {
            id,
            guildId: '100',
            channelId: id,
            channel,
        });
    };
    update('500', '210', '300');
    update('501', '600', '300');
    update('502', '210', '700');
    update('503', '210', null);
    update('504', '210', '300');
    client.emit(Events.MessageDelete, {
        id: '500',
        channelId: '500',
        guildId: '100',
    });
    await Promise.all(pending);
    stop();
    assert.deepEqual(calls.sort(), ['delete 500', 'edit 504']);
});

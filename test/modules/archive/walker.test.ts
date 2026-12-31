import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { Events, type Client } from 'discord.js';
import { KeyedQueue } from '../../../src/core/util/keyedQueue';
import { listenToArchiveEdits } from '../../../src/modules/archive/events';
import type { FileOutcome } from '../../../src/modules/archive/fileFetch';
import type { MessageRow } from '../../../src/modules/archive/store';
import type { FileRef, RawUser } from '../../../src/modules/archive/types';
import { ArchiveWalker, toPage } from '../../../src/modules/archive/walker';
import { createRecordingLogger } from '../../support/fakes';
import { attachment, progress, rawMessage } from './fakes';

const NOW = new Date('2026-11-26T12:00:00Z');
const FAR = () => Date.now() + 60_000;

/** An archive store that records what the walker did. */
function fakeStore(optedOut: string[] = []) {
    const calls: string[] = [];
    const saved: MessageRow[] = [];

    const store = {
        saveMessages: async (_g: string, rows: readonly MessageRow[]) => {
            saved.push(...rows);
            return {
                kept: rows.filter((r) => !r.redacted).map((r) => r.message),
                hashes: [],
            };
        },
        optedOut: async (ids: readonly string[]) =>
            new Set(ids.filter((id) => optedOut.includes(id))),

        advance: async (_c: string, afterId: string, added: number) => {
            calls.push(`advance ${afterId} +${added}`);
        },
        caughtUp: async () => {
            calls.push('caughtUp');
        },
        setStatus: async (_c: string, status: string) => {
            calls.push(`status ${status}`);
        },
        failed: async (_c: string, error: string) => {
            calls.push(`failed ${error}`);
        },
    };
    return { store, calls, saved };
}

/** Pages served after each `after` ID. */
function source(pages: Record<string, unknown[] | Error>) {
    const asked: string[] = [];
    return {
        asked,
        source: {
            page: async (_c: string, afterId: string) => {
                asked.push(afterId);
                const page = pages[afterId] ?? [];
                if (page instanceof Error) throw page;
                return page;
            },
        },
    };
}

function walker(
    store: ReturnType<typeof fakeStore>['store'],
    src: ReturnType<typeof source>['source'],
    outcome: FileOutcome = 'stored'
) {
    const authors: RawUser[][] = [];
    const fetched: string[] = [];
    const queue = new KeyedQueue();
    const w = new ArchiveWalker({
        queue,
        store,
        files: { remove: async () => assert.fail() },
        source: src,
        members: {
            refresh: async (_g: string, list: readonly RawUser[]) => {
                authors.push([...list]);
            },
        },
        fetcher: {
            fetch: async (ref: FileRef) => {
                fetched.push(ref.sourceId);
                return outcome;
            },
        },
        logger: createRecordingLogger(),
        now: () => NOW,
    });
    return { w, authors, fetched, queue };
}

describe('ArchiveWalker', () => {
    it('walks pages oldest first until an empty page, then is current', async () => {
        const fake = fakeStore();
        const { source: src, asked } = source({
            '0': [rawMessage('12'), rawMessage('11')],
            '12': [rawMessage('13', { attachments: [attachment('20')] })],
        });
        const { w, fetched } = walker(fake.store, src);
        const result = await w.walk(progress(), FAR());
        assert.deepEqual(asked, ['0', '12', '13']);
        assert.deepEqual(
            fake.saved.map((r) => r.message.id),
            ['11', '12', '13']
        );
        assert.deepEqual(fake.calls, [
            'advance 12 +2',
            'advance 13 +1',
            'caughtUp',
        ]);
        assert.deepEqual(fetched, ['20']);
        assert.deepEqual(result, { messages: 3, files: 1, more: false });
    });

    it('ends a live walk at a short page without a second request', async () => {
        const fake = fakeStore();
        const full = Array.from({ length: 100 }, (_, i) =>
            rawMessage(String(1000 + i))
        );
        const { source: src, asked } = source({
            '0': full,
            '1099': [rawMessage('2000')],
        });
        const { w } = walker(fake.store, src);
        await w.walk(progress(), FAR(), true);
        assert.deepEqual(asked, ['0', '1099']);
        assert.deepEqual(fake.calls, [
            'advance 1099 +100',
            'advance 2000 +1',
            'caughtUp',
        ]);
    });

    it('does not count a failed live walk against the channel', async () => {
        const fake = fakeStore();
        const src = source({ '0': new Error('down') }).source;
        await walker(fake.store, src).w.walk(progress(), FAR(), true);
        assert.deepEqual(fake.calls, []);
        fake.store.saveMessages = async () => {
            throw new Error('down');
        };
        const page = source({ '0': [rawMessage('11')] }).source;
        await walker(fake.store, page).w.walk(progress(), FAR(), true);
        assert.deepEqual(fake.calls, []);
    });

    it('stores an opted-out author redacted, without members or files', async () => {
        const fake = fakeStore(['300']);
        const { source: src } = source({
            '0': [rawMessage('11', { attachments: [attachment('20')] })],
        });
        const { w, authors, fetched } = walker(fake.store, src);
        await w.walk(progress(), FAR());
        assert.equal(fake.saved[0]?.redacted, true);
        assert.deepEqual(authors, [[]]);
        assert.deepEqual(fetched, []);
    });

    it('marks a channel forbidden on 403 and counts other failures', async () => {
        const forbidden = Object.assign(new Error('Missing Access'), {
            status: 403,
        });
        const fake = fakeStore();
        await walker(fake.store, source({ '0': forbidden }).source).w.walk(
            progress(),
            FAR()
        );
        assert.deepEqual(fake.calls, ['status forbidden']);
        const other = fakeStore();
        await walker(
            other.store,
            source({ '0': new Error('sensitive provider response') }).source
        ).w.walk(progress(), FAR());
        assert.deepEqual(other.calls, ['failed Archive operation failed']);
    });

    it('orders a live deletion after a page already being read', async () => {
        const fake = fakeStore();
        const client = new EventEmitter();
        const src = source({ '0': [rawMessage('11')] }).source;
        const read = src.page;
        src.page = async (channel, after) => {
            if (after === '0')
                client.emit(Events.MessageDelete, {
                    guildId: '100',
                    channelId: channel,
                    id: '11',
                });
            return read(channel, after);
        };
        const { w, queue } = walker(fake.store, src);
        const pending: Promise<void>[] = [];
        const stop = listenToArchiveEdits(
            client as unknown as Client,
            {
                edited: async () => assert.fail(),
                deleted: async (id) => {
                    assert.equal(fake.saved[0]?.message.id, id);
                    fake.saved.length = 0;
                },
            },
            queue,
            new Set(),
            (_task, fn) =>
                (...args) => {
                    pending.push(Promise.resolve(fn(...args)));
                }
        );
        await w.walk(progress(), FAR());
        await Promise.all(pending);
        stop();
        assert.equal(pending.length, 1);
        assert.deepEqual(fake.saved, []);
        assert.equal(client.listenerCount(Events.MessageDelete), 0);
    });

    it('holds the cursor after a failed page commit and omits the payload', async () => {
        const fake = fakeStore();
        fake.store.saveMessages = async () => {
            throw new Error('private query text');
        };
        const run = walker(
            fake.store,
            source({ '0': [rawMessage('11')] }).source
        );
        await run.w.walk(progress(), FAR());
        assert.deepEqual(fake.calls, ['failed Archive operation failed']);
        assert.deepEqual(run.fetched, []);
    });

    it('stops at the deadline with pages left', async () => {
        const fake = fakeStore();
        const { source: src, asked } = source({ '0': [rawMessage('11')] });
        const result = await walker(fake.store, src).w.walk(
            progress(),
            Date.now() - 1
        );
        assert.deepEqual(asked, []);
        assert.equal(result.more, true);
    });

    it('refuses to advance past an invalid, repeated, or misrouted row', async () => {
        const wrong = rawMessage('11', { channel_id: '400' });
        for (const page of [
            [{ id: '15' }, rawMessage('12')],
            [rawMessage('11'), rawMessage('11')],
            [wrong],
            [rawMessage('9')],
            [rawMessage('11', { attachments: undefined })],
            Array(101).fill(rawMessage('11')),
        ]) {
            const fake = fakeStore();
            const run = walker(fake.store, source({ '10': page }).source);
            await run.w.walk(progress({ afterId: '10' }), FAR());
            assert.equal(fake.saved.length, 0);
            assert.equal(fake.calls.length, 1);
            assert.match(fake.calls[0], /^failed/);
        }
        assert.equal(toPage([], '200', '0').lastId, null);
    });
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it, type TestContext } from 'node:test';
import { Events, type Client } from 'discord.js';
import { KeyedQueue } from '../../../src/core/util/keyedQueue';
import {
    LIVE_GROUP_MS,
    listenToNewMessages,
    LiveArchive,
    liveWalk,
    MAX_LIVE_WAITING,
    MAX_LIVE_WALKS,
} from '../../../src/modules/archive/liveArchive';
import type {
    ArchiveTarget,
    ChannelProgress,
} from '../../../src/modules/archive/types';
import { createRecordingLogger } from '../../support/fakes';
import { progress } from './fakes';

const target = (channelId: string): ArchiveTarget => ({
    channelId,
    guildId: '100',
    kind: 'channel',
    parentId: null,
});
function deferred() {
    let resolve: () => void = () => assert.fail();
    let reject: (error: Error) => void = () => assert.fail();
    const promise = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A scheduler whose walks finish when the test says so. */
function scheduler(t: TestContext) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started: string[] = [];
    const running: ReturnType<typeof deferred>[] = [];
    const logger = createRecordingLogger();
    const live = new LiveArchive((to) => {
        started.push(to.channelId);
        const walk = deferred();
        running.push(walk);
        return walk.promise;
    }, logger);
    const tick = () => t.mock.timers.tick(LIVE_GROUP_MS);
    return { live, started, running, logger, tick };
}

describe('LiveArchive', () => {
    it('groups a burst in one channel and does not extend the wait', (t) => {
        const { live, started } = scheduler(t);
        live.notice(target('1'));
        t.mock.timers.tick(LIVE_GROUP_MS - 1);
        live.notice(target('1'));
        assert.deepEqual(started, []);
        t.mock.timers.tick(1);
        assert.deepEqual(started, ['1']);
    });

    it('checks again for a message that arrives during a check, after it ends', async (t) => {
        const { live, started, running, tick } = scheduler(t);
        live.notice(target('1'));
        tick();
        live.notice(target('1'));
        tick();
        assert.deepEqual(started, ['1']);
        running[0]?.resolve();
        await settle();
        assert.deepEqual(started, ['1', '1']);
    });

    it('caps running checks and continues after one fails', async (t) => {
        const { live, started, running, logger, tick } = scheduler(t);
        for (let i = 0; i <= MAX_LIVE_WALKS; i++) live.notice(target(`${i}`));
        tick();
        assert.equal(started.length, MAX_LIVE_WALKS);
        running[0]?.reject(new Error('private detail'));
        await settle();
        assert.equal(started.length, MAX_LIVE_WALKS + 1);
        assert.equal(logger.entries.length, 1);
        assert.doesNotMatch(JSON.stringify(logger.entries), /private detail/);
    });

    it('bounds the waiting channels', async (t) => {
        const { live, started, running, tick } = scheduler(t);
        for (let i = 0; i < MAX_LIVE_WAITING + 5; i++)
            live.notice(target(`${i}`));
        tick();
        for (let i = 0; i < running.length; i++) {
            running[i]?.resolve();
            await settle();
        }
        assert.equal(started.length, MAX_LIVE_WAITING);
    });

    it('drops waiting checks on stop and waits for the running one', async (t) => {
        const { live, started, running, tick } = scheduler(t);
        live.notice(target('1'));
        tick();
        live.notice(target('2'));
        let stopped = false;
        const stop = live.stop().then(() => {
            stopped = true;
        });
        live.notice(target('3'));
        tick();
        await settle();
        assert.equal(stopped, false);
        running[0]?.resolve();
        await stop;
        assert.deepEqual(started, ['1']);
    });
});

function walks(stored: ChannelProgress | null, guild = '100') {
    const walked: unknown[] = [];
    const ensured: string[] = [];
    let row = stored;
    const walk = liveWalk({
        store: {
            channels: async () => (row ? [row] : []),
            ensureChannels: async (targets) => {
                for (const to of targets) {
                    ensured.push(to.channelId);
                    row = progress({ ...to });
                }
            },
        },
        walker: {
            walk: async (channel, _deadline, live) => {
                walked.push([channel.channelId, live]);
                return { messages: 1, files: 0, more: false };
            },
        },
        walks: new KeyedQueue(),
        listGuildLinks: async () => [
            { id: 'l', discordGuildId: guild, fluxerGuildId: 'f' },
        ],
        now: () => new Date(),
    });
    return { walk, walked, ensured };
}

describe('liveWalk', () => {
    it('walks a current channel and adds a new thread', async () => {
        const known = walks(progress({ status: 'current' }));
        await known.walk(target('200'));
        assert.deepEqual(known.walked, [['200', true]]);
        const fresh = walks(null);
        await fresh.walk({ ...target('300'), kind: 'thread', parentId: '200' });
        assert.deepEqual(fresh.ensured, ['300']);
        assert.deepEqual(fresh.walked, [['300', true]]);
    });

    it('leaves unlinked, unknown, unfinished and stopped channels alone', async () => {
        const cases = [
            walks(progress({ status: 'current' }), '999'),
            walks(null),
            walks(progress({ status: 'walking' })),
            walks(
                progress({ status: 'walking', kind: 'thread', afterId: '5' })
            ),
            walks(progress({ status: 'failed' })),
            walks(progress({ status: 'forbidden' })),
        ];
        for (const c of cases) {
            await c.walk(target('200'));
            assert.deepEqual(c.walked, []);
            assert.deepEqual(c.ensured, []);
        }
    });
});

describe('listenToNewMessages', () => {
    it('reports channels and threads in scope until stopped', () => {
        const client = new EventEmitter();
        const seen: ArchiveTarget[] = [];
        const stop = listenToNewMessages(
            client as unknown as Client,
            (to) => seen.push(to),
            new Set(['900']),
            (_task, fn) =>
                (...args) =>
                    void fn(...args)
        );
        const send = (
            channelId: string,
            parentId: string | null,
            thread = false,
            guildId: string | null = '100'
        ) =>
            client.emit(Events.MessageCreate, {
                guildId,
                channelId,
                channel: {
                    parentId,
                    isThread: () => thread,
                    parent: { parentId: thread ? '901' : null },
                },
            });
        send('200', null);
        send('300', '200', true);
        send('900', null);
        send('301', '900', true);
        send('201', '900');
        send('400', null, false, null);
        stop();
        send('200', null);
        assert.deepEqual(
            seen.map((s) => [s.channelId, s.kind, s.parentId]),
            [
                ['200', 'channel', null],
                ['300', 'thread', '200'],
            ]
        );
        assert.equal(client.listenerCount(Events.MessageCreate), 0);
    });
});

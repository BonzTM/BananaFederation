import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StatusSignal } from '../../../src/modules/guild-sync/statusSignal';
import {
    importLinks,
    reportFinished,
    reporter,
    noticeCategory,
} from '../../../src/modules/history/module';
import type { HistoryImporter } from '../../../src/modules/history/importer';
import { createRecordingLogger } from '../../support/fakes';

describe('StatusSignal', () => {
    it('reaches the listener until it stops listening', () => {
        const signal = new StatusSignal();
        const heard: string[] = [];
        signal.notify('before');
        const stop = signal.listen((id) => heard.push(id));
        signal.notify('a');
        stop();
        signal.notify('b');
        assert.deepEqual(heard, ['a']);
    });
});

describe('history and the status message', () => {
    it('asks for a status update after each link it ran', async () => {
        const signal = new StatusSignal();
        const heard: string[] = [];
        signal.listen((id) => heard.push(id));
        const importer = {
            run: async (link: { id: string }) => {
                if (link.id === 'a') throw new Error('db down');
                return false;
            },
            waiting: async () => false,
        } as unknown as HistoryImporter;
        await importLinks(
            {
                listGuildLinks: async () => [
                    { id: 'a', discordGuildId: '1', fluxerGuildId: '2' },
                    { id: 'b', discordGuildId: '3', fluxerGuildId: '4' },
                ],
                statusSignal: signal,
            },
            importer,
            createRecordingLogger()
        );
        assert.deepEqual(heard, ['a', 'b']);
    });

    it('dedupes each kind of history notice on its own', () => {
        assert.equal(noticeCategory('done:10:2:0'), 'done');
        assert.equal(noticeCategory('failed:job-1'), 'failed');
        assert.equal(noticeCategory('survey'), 'survey');
        assert.notEqual(
            noticeCategory('failed:job-1'),
            noticeCategory('done:1:0:0')
        );
    });
});

it('remembers only delivered results across reporter restarts per link', async () => {
    const keys = new Map<string, string>();
    const store = {
        lastResult: async (id: string) => keys.get(id) ?? null,
        saveResult: async (id: string, key: string) => {
            keys.set(id, key);
        },
    };
    const sent: string[] = [];
    const send = async (channel: string, text: string) => {
        sent.push(channel + text);
    };
    const post = (id: string, key: string) =>
        reportFinished(store, send, id, 'admin', key, key);
    await reportFinished(store, send, 'a', null, 'first', 'first');
    await assert.rejects(
        reportFinished(
            store,
            async () => {
                throw new Error('offline');
            },
            'a',
            'admin',
            'first',
            'first'
        )
    );
    await post('a', 'first');
    await post('a', 'first');
    await post('b', 'first');
    await post('a', 'changed');
    assert.deepEqual(sent, ['adminfirst', 'adminfirst', 'adminchanged']);
});

it('routes completions through saved results and deduplicates ordinary notices separately', async () => {
    const calls: string[] = [];
    const store = {
        lastResult: async () => 'done:old',
        saveResult: async (_id: string, key: string) => {
            calls.push('save ' + key);
        },
    };
    const post = reporter(
        store,
        async () => 'admin',
        async (_channel, text) => {
            calls.push('send ' + text);
        },
        createRecordingLogger()
    );
    await post('a', 'done:old', 'old');
    await post('a', 'done:new', 'new');
    await post('a', 'failed:1', 'failure');
    await post('a', 'failed:1', 'failure');
    assert.deepEqual(calls, ['send new', 'save done:new', 'send failure']);
});

it('retries delivery but warns once per distinct result with safe error context', async () => {
    const logger = createRecordingLogger();
    let attempts = 0;
    const store = {
        lastResult: async () => null,
        saveResult: async () => assert.fail('undelivered'),
    };
    const post = reporter(
        store,
        async () => 'admin',
        async () => {
            attempts++;
            throw new TypeError(
                'offline https://example.org/private?token=secret'
            );
        },
        logger
    );
    for (const key of ['done:a', 'done:a', 'done:b', 'done:a'])
        await post('a', key, key);
    assert.equal(attempts, 4);
    assert.equal(logger.entries.length, 2);
    assert.match(
        logger.entries[0].message,
        /TypeError: offline https:\/\/example.org/
    );
    assert.doesNotMatch(JSON.stringify(logger.entries), /private|secret/);
});

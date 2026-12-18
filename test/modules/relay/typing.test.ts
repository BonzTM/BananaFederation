import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createTypingRelay } from '../../../src/modules/relay/typing';
import * as guard from '../../../src/core/platforms/fluxerApiGuard';

const human = {
    channelId: 'room',
    guildId: 'guild',
    userId: 'user',
    selfId: 'self',
    source: async () => ({ bot: false, relayed: true }),
};

type Ports = Parameters<typeof createTypingRelay>[0];

function fixture(
    destination: Ports['destination'] = 'discord',
    overrides: Partial<Ports> = {}
) {
    let now = 0;
    const calls: string[] = [];
    const logs: string[] = [];
    const counts: string[] = [];
    const relay = createTypingRelay({
        destination,
        now: () => now,
        guard,
        lookup: async (id) =>
            id === 'missing' ? null : id === 'alias' ? 'room' : id,
        resolve: async (id) => ({
            sendTyping: async () => {
                calls.push(id);
                if (id.startsWith('fail')) throw new Error('failed');
            },
        }),
        debug: (message) => logs.push(message),
        count: (outcome) => counts.push(outcome),
        ...overrides,
    });
    return {
        relay,
        calls,
        logs,
        counts,
        at: (time: number) => {
            now = time;
        },
    };
}

it('ignores unlinked channels, DMs, threads, bots, unknown users, and self', async () => {
    const f = fixture();
    for (const change of [
        { channelId: 'missing' },
        { guildId: null },
        { userId: 'self' },
        { source: async () => ({ bot: true, relayed: true }) },
        { source: async () => ({ bot: null, relayed: true }) },
        { source: async () => ({ bot: false, relayed: false }) },
    ])
        await f.relay({ ...human, ...change });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.logs, []);
});

for (const side of ['discord', 'fluxer'] as const) {
    it(
        'reserves each linked ' + side + ' destination once per interval',
        async () => {
            const f = fixture(side);
            await Promise.all([
                f.relay(human),
                f.relay({ ...human, channelId: 'alias', userId: 'other' }),
            ]);
            await f.relay({ ...human, channelId: 'second' });
            f.at(7999);
            await f.relay(human);
            assert.deepEqual(f.calls, ['room', 'second']);
            f.at(8000);
            await f.relay(human);
            assert.deepEqual(f.calls, ['room', 'second', 'room']);
            assert.deepEqual(f.counts.sort(), [
                'sent',
                'sent',
                'sent',
                'throttled',
                'throttled',
            ]);
        }
    );
}

it('drops overflow without evicting active channels and releases expired slots', async () => {
    const f = fixture();
    for (let i = 0; i < 513; i++)
        await f.relay({ ...human, channelId: String(i) });
    await f.relay({ ...human, channelId: '0' });
    assert.equal(f.calls.length, 512);
    f.at(8000);
    await f.relay(human);
    assert.equal(f.calls[f.calls.length - 1], 'room');
});

it('swallows failures without retry and limits debug output per destination for a minute', async () => {
    const f = fixture();
    const send = (channelId = 'fail') => f.relay({ ...human, channelId });
    await send();
    assert.deepEqual(f.counts, []);
    await send();
    assert.deepEqual(f.counts, ['throttled']);
    assert.deepEqual(f.calls, ['fail']);
    f.at(8000);
    await send();
    await send('fail2');
    assert.equal(f.logs.length, 2);
    f.at(60000);
    await send();
    assert.equal(f.logs.length, 3);
    assert.deepEqual(f.calls, ['fail', 'fail', 'fail2', 'fail']);
});

it('stops a send-generated self event without a return send', async () => {
    const reverse = fixture('discord');
    const outcomes: string[] = [];
    const forward = createTypingRelay({
        destination: 'fluxer',
        now: () => 0,
        guard,
        lookup: async () => 'linked',
        resolve: async (channelId) => ({
            sendTyping: () =>
                reverse.relay({ ...human, channelId, userId: human.selfId }),
        }),
        debug: () => assert.fail('unexpected failure'),
        count: (outcome) => outcomes.push(outcome),
    });
    await forward(human);
    assert.deepEqual(outcomes, ['sent']);
    assert.deepEqual(reverse.calls, []);
});

it('remembers a missing link for 30 seconds before discovering a new link', async () => {
    let lookups = 0;
    const f = fixture('discord', {
        lookup: async () => (++lookups === 1 ? null : 'linked'),
    });
    await f.relay(human);
    f.at(29_999);
    await f.relay(human);
    assert.equal(lookups, 1);
    assert.deepEqual(f.calls, []);
    f.at(30_000);
    await f.relay(human);
    assert.equal(lookups, 2);
    assert.deepEqual(f.calls, ['linked']);
});

it('bounds remembered misses without losing the first entry', async () => {
    let lookups = 0;
    const f = fixture('discord', {
        lookup: async () => {
            lookups++;
            return null;
        },
    });
    for (let i = 0; i < 513; i++)
        await f.relay({ ...human, channelId: String(i) });
    await f.relay({ ...human, channelId: '0' });
    assert.equal(lookups, 513);
    await f.relay({ ...human, channelId: '512' });
    assert.equal(lookups, 514);
});

it('throttles an unresolved destination before either platform resolution', async (t) => {
    const source = t.mock.fn(human.source);
    const resolve = t.mock.fn(async () => null);
    const f = fixture('fluxer', { resolve });
    await f.relay({ ...human, source });
    f.at(7999);
    await f.relay({ ...human, source });
    assert.equal(source.mock.callCount(), 1);
    assert.equal(resolve.mock.callCount(), 1);
    assert.deepEqual(f.counts, ['throttled']);
    f.at(8000);
    await f.relay({ ...human, source });
    assert.equal(resolve.mock.callCount(), 2);
});

it('counts a send only after it succeeds', async () => {
    const observed: string[] = [];
    const f = fixture('fluxer', {
        resolve: async () => ({
            sendTyping: async () => {
                observed.push('sending');
            },
        }),
        count: (outcome) => observed.push(outcome),
    });
    await f.relay(human);
    assert.deepEqual(observed, ['sending', 'sent']);
});

it('marks a Fluxer block on send and suppresses subsequent typing', async (t) => {
    t.after(guard.markFluxerApiOk);
    const resolve = t.mock.fn(async () => ({
        sendTyping: async () => {
            throw { code: 'IP_BANNED' };
        },
    }));
    const f = fixture('fluxer', { resolve });
    await f.relay(human);
    assert.ok(guard.isFluxerApiBlocked());
    await f.relay({ ...human, channelId: 'other' });
    assert.equal(resolve.mock.callCount(), 1);
    assert.deepEqual(f.counts, []);
});

it('stops before sending if Fluxer becomes blocked during resolution', async (t) => {
    t.after(guard.markFluxerApiOk);
    const sendTyping = t.mock.fn(async () => {});
    const f = fixture('fluxer', {
        resolve: async () => {
            guard.markFluxerApiBlocked();
            return { sendTyping };
        },
    });
    await f.relay(human);
    assert.equal(sendTyping.mock.callCount(), 0);
});

it('marks a block from Fluxer source resolution before attempting Discord', async (t) => {
    t.after(guard.markFluxerApiOk);
    const f = fixture('discord');
    await f.relay({
        ...human,
        source: async () => {
            throw new Error('temporarily blocked from the Fluxer API');
        },
    });
    assert.ok(guard.isFluxerApiBlocked());
    assert.deepEqual(f.calls, []);
});

it('keeps the interval between actual sends after slow resolution', async () => {
    const f = fixture('fluxer');
    await f.relay({
        ...human,
        source: async () => {
            f.at(2000);
            return human.source();
        },
    });
    f.at(9999);
    await f.relay(human);
    assert.deepEqual(f.calls, ['room']);
    f.at(10000);
    await f.relay(human);
    assert.deepEqual(f.calls, ['room', 'room']);
});

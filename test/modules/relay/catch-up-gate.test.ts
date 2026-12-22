import assert from 'node:assert/strict';
import { isContentEdit } from '../../../src/modules/relay/edits';
import { describe, it } from 'node:test';
import {
    orderedChange,
    createCatchUpHooks,
    RelayGate,
    SideRelay,
    type AlreadyCopied,
} from '../../../src/modules/relay/catchUp/gate';
import { createRecordingLogger } from '../../support/fakes';

function gate(open: boolean, copied: AlreadyCopied = async () => false) {
    return new RelayGate(copied, createRecordingLogger(), open);
}

/** A promise and the function that settles it. */
function deferred() {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

describe('catch-up gate', () => {
    it('relays live messages at once while closed', async () => {
        let checks = 0;
        const g = gate(false, async () => {
            checks += 1;
            return true;
        });
        const sent: string[] = [];
        await g.live('discord', 'c', 'm1', async () => {
            sent.push('m1');
        });
        assert.deepEqual(sent, ['m1']);
        assert.equal(checks, 0, 'a closed gate adds no lookups');
    });

    it('holds live messages behind a catch-up of their channel', async () => {
        const g = gate(true);
        const order: string[] = [];
        const hold = deferred();
        const catchUp = g.exclusive('discord', 'c', async () => {
            await hold.promise;
            order.push('catch-up');
            return 3;
        });
        const live = g.live('discord', 'c', 'm1', async () => {
            order.push('live');
        });
        const other = g.live('discord', 'other', 'm2', async () => {
            order.push('other channel');
        });
        await other;
        hold.release();
        assert.equal(await catchUp, 3);
        await live;
        assert.deepEqual(order, ['other channel', 'catch-up', 'live']);
    });

    it('drops a live message catch-up already copied', async () => {
        const copied = new Set<string>();
        const g = gate(true, async (side, id) => copied.has(`${side}:${id}`));
        const sent: string[] = [];
        await g.exclusive('fluxer', 'c', async () => {
            sent.push('catch-up m1');
            copied.add('fluxer:m1');
        });
        await g.live('fluxer', 'c', 'm1', async () => {
            sent.push('live m1');
        });
        assert.deepEqual(sent, ['catch-up m1']);
    });

    it('relays a live message when the copy check fails', async () => {
        const logger = createRecordingLogger();
        const g = new RelayGate(
            async () => {
                throw new Error('db down');
            },
            logger,
            true
        );
        const sent: string[] = [];
        await g.live('discord', 'c', 'm1', async () => {
            sent.push('m1');
        });
        assert.deepEqual(sent, ['m1']);
        assert.match(logger.entries[0].message, /m1 failed, relaying/);
    });

    it('relays between recurring scans when the copy check fails', async () => {
        const logger = createRecordingLogger();
        const gate = new RelayGate(
            async () => {
                throw new TypeError('store unavailable');
            },
            logger,
            false,
            true
        );
        const sent: string[] = [];
        await gate.live('discord', 'c', 'm1', async () => {
            sent.push('m1');
        });
        assert.deepEqual(sent, ['m1']);
        assert.match(logger.entries[0].message, /failed, relaying.*TypeError/);
        assert.doesNotMatch(logger.entries[0].message, /store unavailable/);
    });

    it('passes a failed catch-up on to its caller', async () => {
        const g = gate(true);
        await assert.rejects(
            g.exclusive('discord', 'c', async () => {
                throw new Error('boom');
            }),
            /boom/
        );
        const sent: string[] = [];
        await g.live('discord', 'c', 'm1', async () => {
            sent.push('m1');
        });
        assert.deepEqual(sent, ['m1'], 'the channel is not left blocked');
    });
});

describe('catch-up side relay', () => {
    it('sends live and caught-up messages through the bound relay', async () => {
        const hooks = createCatchUpHooks(gate(true));
        const sent: string[] = [];
        const sink = {
            relayMessage: async (m: { id: string; channelId: string }) => {
                sent.push(m.id);
            },
        };
        const side = hooks.discord as unknown as SideRelay<{
            id: string;
            channelId: string;
        }>;
        const live = side.bind(sink);
        await live({ id: 'live', channelId: 'c' });
        await side.relay({ id: 'caught-up', channelId: 'c' });
        assert.deepEqual(sent, ['live', 'caught-up']);
        assert.equal(side.bound, true);
    });

    it('refuses catch-up before a relay is bound', async () => {
        const side = new SideRelay<{ id: string; channelId: string }>(
            'fluxer',
            gate(true)
        );
        assert.equal(side.bound, false);
        await assert.rejects(
            side.relay({ id: 'm', channelId: 'c' }),
            /No fluxer relay is bound/
        );
    });

    it('uses the newest binding after a client restart', async () => {
        const side = new SideRelay<{ id: string; channelId: string }>(
            'fluxer',
            gate(false)
        );
        const sent: string[] = [];
        side.bind({ relayMessage: async () => void sent.push('old') });
        side.bind({ relayMessage: async () => void sent.push('new') });
        await side.relay({ id: 'm', channelId: 'c' });
        assert.deepEqual(sent, ['new']);
    });
});

it('keeps edits and deletes behind the create even with scans disabled', async () => {
    const side = new SideRelay<{ id: string; channelId: string }>(
        'discord',
        gate(false)
    );
    const hold = deferred();
    const order: string[] = [];
    const live = side.bind({
        relayMessage: async () => {
            await hold.promise;
            order.push('create');
        },
    });
    const create = live({ id: '1', channelId: 'channel' });
    const edit = side.change('channel', async () => {
        order.push('edit');
    });
    const remove = side.change('channel', async () => {
        order.push('delete');
    });
    await side.change('other', async () => {
        order.push('independent');
    });
    assert.deepEqual(order, ['independent']);
    hold.release();
    await Promise.all([create, edit, remove]);
    assert.deepEqual(order, ['independent', 'create', 'edit', 'delete']);
});

it('uses gateway arrival time for uncached edits delayed by a channel scan', async (t) => {
    const arrival = 1700000000000;
    const clock = t.mock.method(Date, 'now', () => arrival);
    const g = gate(true);
    const hold = deferred();
    const scan = g.exclusive('discord', 'channel', () => hold.promise);
    const message = { editedTimestamp: arrival - 1000 };
    let edited = false;
    const update = orderedChange(
        new SideRelay('discord', g),
        'channel',
        { side: 'discord', change: 'edit' },
        createRecordingLogger(),
        async (receivedAt) => {
            edited = isContentEdit(null, message, receivedAt);
        }
    );
    clock.mock.mockImplementation(() => arrival + 120000);
    assert.equal(isContentEdit(null, message, Date.now()), false);
    hold.release();
    await Promise.all([scan, update]);
    assert.equal(edited, true);
});

describe('orderedChange', () => {
    async function failedDelete(error: unknown) {
        const logger = createRecordingLogger();
        await orderedChange(
            undefined,
            '123',
            { side: 'fluxer', change: 'delete' },
            logger,
            () => Promise.reject(error)
        );
        return logger.entries;
    }

    it('logs only safe details from a failed relay request', async () => {
        class DiscordAPIError extends Error {
            status = 403;
            code = 50013;
        }
        const error = new DiscordAPIError(
            'GET https://example.invalid/fake-token'
        );
        assert.deepEqual(await failedDelete(error), [
            {
                level: 'error',
                message:
                    '[relay] Could not apply a fluxer delete in channel 123 (DiscordAPIError status 403 code 50013)',
                meta: [],
            },
        ]);
    });

    it('logs the Fluxer error name and status code for a discord edit', async () => {
        class _FluxerAPIError extends Error {
            name = 'FluxerAPIError';
            statusCode = 404;
            code = 'UNKNOWN_MESSAGE';
        }
        const error = new _FluxerAPIError('GET https://example.invalid/token');
        const logger = createRecordingLogger();
        await orderedChange(
            undefined,
            '123',
            { side: 'discord', change: 'edit' },
            logger,
            () => Promise.reject(error)
        );
        assert.deepEqual(logger.entries, [
            {
                level: 'error',
                message:
                    '[relay] Could not apply a discord edit in channel 123 (FluxerAPIError status 404 code UNKNOWN_MESSAGE)',
                meta: [],
            },
        ]);
    });

    it('omits string statuses and invalid error names', async () => {
        const error = Object.assign(new Error(), {
            status: '403',
            name: 'Bad/Error',
        });
        const [entry] = await failedDelete(error);
        assert.equal(
            entry.message,
            '[relay] Could not apply a fluxer delete in channel 123 (Error)'
        );
    });

    it('falls back to Error for strings and unrecognized classes', async () => {
        class RequestFailure extends Error {}
        for (const error of ['failed', new RequestFailure()]) {
            const [entry] = await failedDelete(error);
            assert.equal(
                entry.message,
                '[relay] Could not apply a fluxer delete in channel 123 (Error)'
            );
        }
    });

    it('omits unsafe string codes', async () => {
        const error = Object.assign(new TypeError(), { code: 'BAD/token' });
        const [entry] = await failedDelete(error);
        assert.equal(
            entry.message,
            '[relay] Could not apply a fluxer delete in channel 123 (TypeError)'
        );
    });
});

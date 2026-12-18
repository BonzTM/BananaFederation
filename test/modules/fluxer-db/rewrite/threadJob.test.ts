import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    BridgeThreads,
    ThreadJob,
} from '../../../../src/modules/fluxer-db/rewrite/threadJob';
import { ConnectionError, type Sequelize } from 'sequelize';

function job(
    apply: boolean,
    logs: string[],
    failure?: Error,
    undo?: () => Promise<void>,
    fresh = (_side: 'bridge' | 'fluxer'): Sequelize => {
        throw new Error('unavailable ' + _side);
    },
    bridgeFailure = false
) {
    const bridge = new BridgeThreads({} as Sequelize);
    bridge.threadMap = async () =>
        new Map([
            ['31', '21'],
            ['32', '22'],
            ['33', '23'],
        ]);
    bridge.replyTargets =
        bridge.emojis =
        bridge.copiesIn =
            async () => new Map();
    bridge.archived = async () => null;
    bridge.scopeFor = async () => ({ guild: '41', link: '1', hook: '5' });
    bridge.recordThread = async (_old, _new, _done, _link, prepared) => {
        const reverse = undo ?? (async () => {});
        prepared(reverse);
        if (bridgeFailure && _old === '31') throw failure;
    };
    return new ThreadJob({
        apply,
        fresh,
        bridge,
        botUserId: '42',
        now: () => new Date(0),
        log: (line) => logs.push(line),
        fluxer: {
            threadIds: async () => new Set(),
            webhookIds: async () => new Set(['5']),
            taken: async (id) => id === '22',
            transaction: async (work) => {
                await work({
                    rows: async () => [],
                    run: async () => {
                        if (!failure && !logs.length)
                            throw new Error('write failed');
                    },
                });
                if (!bridgeFailure && failure && !logs.length) throw failure;
            },
        },
    });
}
it('continues after write and planning failures and reports only successful moves', async () => {
    const logs: string[] = [];
    const report = await job(true, logs).run();
    assert.deepEqual(report.skipped, {
        'write failed': 1,
        'new thread ID is taken': 1,
    });
    assert.deepEqual(report.oldThreadIds, ['33']);
    assert.equal(report.moved, 1);
    assert.equal(report.movable, 2);
    assert.match(logs.join(' '), /31.*write failed.*32.*taken/);
});
it('counts movable threads separately from committed moves in preview', async () => {
    const report = await job(false, []).run();
    assert.equal(report.movable, 2);
    assert.equal(report.moved, 0);
});

it('reverses a recorded move after a rejected commit and continues', async () => {
    let restored = 0;
    const report = await job(
        true,
        [],
        new Error('commit rejected'),
        async () => {
            restored++;
        }
    ).run();
    assert.equal(restored, 1);
    assert.equal(report.reversalFailures, 0);
    assert.deepEqual(report.oldThreadIds, ['33']);
});
it('skips a rejected bridge commit without running the prepared reversal', async () => {
    const logs: string[] = [];
    let reversals = 0;
    const report = await job(
        true,
        logs,
        new Error('deferred constraint failed'),
        async () => {
            reversals++;
        },
        undefined,
        true
    ).run();
    assert.equal(reversals, 0);
    assert.equal(report.reversalFailures, 0);
    assert.doesNotMatch(logs.join('\n'), /THREAD_REVERSAL_FAILED/);
    assert.deepEqual(report.skipped, {
        'deferred constraint failed': 1,
        'new thread ID is taken': 1,
    });
    assert.deepEqual(report.oldThreadIds, ['33']);
});
it('reports an unreversed move separately with both IDs', async () => {
    const logs: string[] = [];
    const report = await job(
        true,
        logs,
        new Error('commit rejected'),
        async () => {
            throw new Error('restore rejected');
        }
    ).run();
    assert.equal(report.reversalFailures, 1);
    assert.deepEqual(report.skipped, { 'new thread ID is taken': 1 });
    assert.deepEqual(
        logs.filter((line) => line.includes('31')),
        [
            'THREAD_REVERSAL_FAILED old=31 new=21 Fluxer rolled back, verify bridge state',
        ]
    );
});
for (const failure of [
    Object.assign(new Error('lost'), { original: { code: '08006' } }),
    new Error('Connection terminated unexpectedly'),
    Object.assign(new Error('denied'), { code: '28P01' }),
    new Error('Connection acquisition timeout'),
    new Error('Client has encountered a connection error'),
    new Error('Client was closed and is not queryable'),
    Object.assign(new ConnectionError(new Error('driver failure')), {
        name: 'CustomError',
    }),
]) {
    it('stops immediately on ' + failure.message, async () => {
        let reversed = false;
        const report = await job(true, [], failure, async () => {
            reversed = true;
        }).run();
        assert.equal(reversed, false);
        assert.equal(report.uncertain, 1);
        assert.equal(report.threads, 1);
        assert.equal(report.stopped, true);
        assert.deepEqual(report.oldThreadIds, []);
    });
}

async function interrupted(side: 'fluxer' | 'bridge', ids: string[] | null) {
    const logs: string[] = [];
    const opened: string[] = [];
    const bindings: string[][] = [];
    let reversed = 0;
    let closed = 0;
    const fresh = (database: string) => {
        opened.push(database);
        return {
            query: async (sql: string, { bind }: { bind: string[] }) => {
                bindings.push(bind);
                if (!ids) throw new Error('read failed');
                if (
                    !sql.includes(
                        database === 'fluxer'
                            ? 'thread_state'
                            : 'addon_object_map'
                    )
                )
                    throw new Error('wrong table');
                return ids.map((id) => ({ id }));
            },
            close: async () => {
                closed++;
            },
        } as unknown as Sequelize;
    };
    const run = job(
        true,
        logs,
        new Error('Query read timeout'),
        async () => {
            reversed++;
        },
        fresh,
        side === 'bridge'
    );
    const report = await run.run();
    assert.equal(run.exitCode, 1);
    assert.deepEqual(opened, [side]);
    assert.deepEqual(bindings, [
        side === 'bridge' ? ['1', '21'] : ['31', '21'],
    ]);
    assert.equal(closed, 1);
    assert.equal(report.stopped, true);
    assert.equal(report.threads, 1);
    return { report, logs, reversed };
}

it('keeps and counts a Fluxer commit confirmed on a fresh connection', async () => {
    const { report, logs, reversed } = await interrupted('fluxer', ['21']);
    assert.equal(reversed, 0);
    assert.equal(report.moved, 1);
    assert.deepEqual(report.oldThreadIds, ['31']);
    assert.match(logs.join(' '), /commit confirmed after a connection error/);
});
it('reverses the bridge only after confirming the old Fluxer ID', async () => {
    const { report, reversed } = await interrupted('fluxer', ['31']);
    assert.equal(reversed, 1);
    assert.equal(report.moved, 0);
    assert.equal(report.uncertain, 0);
});
for (const side of ['fluxer', 'bridge'] as const) {
    it('leaves both sides alone on ambiguous ' + side + ' reads', async () => {
        for (const ids of [[], ['21', '31'], null]) {
            const { report, reversed, logs } = await interrupted(side, ids);
            assert.equal(reversed, 0);
            assert.equal(report.uncertain, 1);
            assert.equal(report.moved, 0);
            assert.deepEqual(logs, ['THREAD_MOVE_UNCERTAIN old=31 new=21']);
        }
    });
}
it('reverses a confirmed bridge commit when Fluxer rolled back', async () => {
    const { report, reversed } = await interrupted('bridge', ['21']);
    assert.equal(reversed, 1);
    assert.equal(report.uncertain, 0);
    assert.equal(report.moved, 0);
});
it('leaves a confirmed bridge rollback alone', async () => {
    const { report, reversed } = await interrupted('bridge', ['31']);
    assert.equal(reversed, 0);
    assert.equal(report.uncertain, 0);
});

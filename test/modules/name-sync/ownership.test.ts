import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    ownershipPass,
    OwnershipLockLog,
} from '../../../src/modules/name-sync/ownership';
import {
    OwnershipStore,
    type Summary,
    COPY_DELAY_MS,
} from '../../../src/modules/name-sync/ownershipStore';
import {
    FluxerOwnershipWriter,
    OwnershipPaused,
    type OwnershipResult,
} from '../../../src/modules/fluxer-db';
import {
    ownershipLayout,
    STORAGE,
} from '../../../src/modules/fluxer-db/contract';
import { createRecordingLogger } from '../../support/fakes';
import type { Sequelize } from 'sequelize';

const link = { id: 'link', discordGuildId: '1', fluxerGuildId: '2' };
const job = {
    discordUserId: '3',
    fluxerUserId: '4',
    stamp: 'epoch',
    previewAfter: null,
};
const copies = ['5', '6', '7'].map((messageId) => ({
    channelId: '8',
    messageId,
}));
const now = new Date('2026-12-01');
function threadLedger() {
    const outcomes = new Map<string, string>();
    const backlog = new Set<string>();
    return {
        outcomes,
        backlog,
        async pendingThreads(
            _link: string,
            _job: typeof job,
            exclude: string[]
        ) {
            return [...backlog].flatMap<{
                id: string;
                previous: 'retry1' | 'retry2' | null;
            }>((id) => {
                const previous = outcomes.get(id) ?? null;
                if (exclude.includes(id)) return [];
                if (
                    previous === null ||
                    previous === 'retry1' ||
                    previous === 'retry2'
                )
                    return [{ id, previous }];
                return [];
            });
        },
        async recordThreads(
            _link: string,
            _job: typeof job,
            rows: Summary['outcomes']
        ) {
            for (const row of rows) outcomes.set(row.id, row.outcome);
        },
    };
}
function fixtureState() {
    return {
        active: true,
        optOut: false,
        target: '4',
        fail: false,
        failures: 0,
    };
}
function fixtureWriter(
    state: ReturnType<typeof fixtureState>,
    calls: string[],
    threadCalls: { ids: readonly string[]; apply: boolean }[]
) {
    return {
        async giveThreadsToMember(
            _guild: string,
            _target: string,
            ids: readonly string[],
            apply: boolean
        ) {
            threadCalls.push({ ids, apply });
            return ids
                .filter((id) => id !== '9')
                .map((thread_id) => ({
                    thread_id,
                    outcome: apply ? ('given' as const) : ('eligible' as const),
                }));
        },
        async giveToMember(
            _guild: string,
            target: string,
            batch: typeof copies,
            apply: boolean
        ): Promise<OwnershipResult[]> {
            calls.push(target + String(apply));
            if (state.fail) throw new Error('private');
            return batch.slice(0, 2).map(({ messageId }, i) => ({
                message_id: messageId,
                outcome: i ? 'already' : apply ? 'given' : 'eligible',
            }));
        },
    };
}
function setup(batch = copies) {
    const threadCalls: { ids: readonly string[]; apply: boolean }[] = [];
    const threads = threadLedger();
    const saved: Summary[] = [];
    const calls: string[] = [];
    const ledger = new Set<string>();
    const state = fixtureState();
    const store = {
        async seed() {},
        async current() {
            return state.active;
        },
        ...threads,
        async due() {
            return state.optOut ? [] : [{ ...job, fluxerUserId: state.target }];
        },
        async copies() {
            return batch.filter((c) => !ledger.has(c.messageId));
        },
        async run(
            _link: string,
            _job: typeof job,
            work: (current: () => Promise<boolean>) => Promise<Summary>
        ) {
            if (!state.active) return null;
            const s = await work(async () => state.active);
            saved.push(s);
            for (const r of s.outcomes) ledger.add(r.id);
            return s;
        },
        async waitForMember() {
            assert.fail();
        },
        async fail() {
            state.failures++;
        },
    };
    const writer = fixtureWriter(state, calls, threadCalls);
    const logger = createRecordingLogger();
    const locks = new OwnershipLockLog(() => now.getTime());
    const pass = (apply = true) =>
        ownershipPass(store, writer, link, apply, logger, now, locks);
    return {
        threadCalls,
        ...threads,
        calls,
        state,
        saved,
        pass,
        ledger,
        logger,
    };
}
it('previews without recording ledger outcomes', async () => {
    const s = setup();
    await s.pass(false);
    assert.deepEqual(s.calls, ['4false']);
    assert.equal(s.saved[0].eligible, 1);
    assert.equal(s.ledger.size, 0);
});
it('resumes from the ledger without retrying refusals and picks up later copies', async () => {
    const s = setup();
    await s.pass();
    await s.pass();
    assert.deepEqual(
        s.saved[0].outcomes.map((x) => x.outcome),
        ['given', 'already', 'refused']
    );
    assert.equal(s.calls.length, 1);
    s.ledger.delete('5');
    await s.pass();
    assert.equal(s.calls.length, 2);
});
it('stops after unlink and resumes for the new target', async () => {
    const s = setup();
    s.state.active = false;
    await s.pass();
    assert.equal(s.calls.length, 0);
    s.state.active = true;
    s.state.target = '9';
    await s.pass();
    assert.deepEqual(s.calls, ['9true']);
});
it('skips opted out jobs', async () => {
    const s = setup();
    s.state.optOut = true;
    await s.pass();
    assert.equal(s.calls.length, 0);
});
it('backs off a failed batch without exposing its error or recording refusals', async () => {
    const s = setup();
    s.state.fail = true;
    await s.pass();
    assert.equal(s.state.failures, 1);
    assert.equal(s.saved.length, 0);
    assert.doesNotMatch(JSON.stringify(s.logger.entries), /private/);
});
it('bounds the age query and excludes opt-outs, ledger entries and Discord webhook copies', async () => {
    const queries: string[] = [];
    const store = new OwnershipStore({
        async query(sql: string, { bind }: { bind: unknown[] }) {
            queries.push(sql);
            if (bind.length === 6) {
                assert.equal(COPY_DELAY_MS, 600000);
                assert.deepEqual(bind[4], new Date(now.getTime() - 600000));
                assert.equal(bind[5], 500);
            }
            return [];
        },
    } as unknown as Sequelize);
    await store.due(link.id);
    await store.copies(link.id, job, true, now);
    assert.match(queries[0], /addon_history_optouts/);
    assert.match(queries[1], /webhook_id/);
    assert.match(queries[1], /addon_ownership_copies/);
    assert.match(queries[1], /max\(posted\)<=\$5/);
});
function writer(version: number, results: object[], layout = ownershipLayout) {
    const calls: string[] = [];
    const instance = new FluxerOwnershipWriter(
        {
            async rows<T extends object>(sql: string) {
                calls.push(sql);
                return (
                    sql.includes('storage_contract')
                        ? [
                              {
                                  installer_version: version,
                                  column_types: STORAGE.columns,
                                  primary_key: STORAGE.primaryKey,
                                  ownership_layout: layout,
                              },
                          ]
                        : results
                ) as T[];
            },
        },
        async () => {
            calls.push('guard');
        }
    );
    return {
        calls,
        instance,
        run: (batch = copies, current?: () => Promise<boolean>) =>
            instance.giveToMember('2', '4', batch, true, current),
    };
}
it('blocks version one before calling ownership', async () => {
    const w = writer(1, []);
    await assert.rejects(w.run(), /required 2/);
    assert.equal(w.calls.length, 1);
});
it('rejects oversized batches before database access', async () => {
    const w = writer(2, []);
    await assert.rejects(w.run(Array(501).fill(copies[0])));
    assert.equal(w.calls.length, 0);
});
it('guards each call and rejects malformed, duplicate, unknown and preview results in apply', async () => {
    const row = { message_id: '5', outcome: 'given' };
    for (const results of [
        [{}],
        [row, row],
        [{ ...row, message_id: '9' }],
        [{ ...row, outcome: 'eligible' }],
    ]) {
        const w = writer(2, results);
        await assert.rejects(w.run());
        assert.equal(w.calls[1], 'guard');
        assert.match(w.calls[2], /give_messages_to_member/);
    }
});

it('records an in-flight transfer after unlink without holding a bridge transaction', async () => {
    let active = true,
        locked = false;
    const calls: string[] = [];
    const store = new OwnershipStore({
        async transaction(work: () => Promise<unknown>) {
            locked = true;
            try {
                return await work();
            } finally {
                locked = false;
            }
        },
        async query(sql: string) {
            calls.push(sql);
            return active ? [{}] : [];
        },
    } as unknown as Sequelize);
    await store.run(link.id, job, async () => {
        assert.equal(locked, false);
        active = false;
        return {
            eligible: 0,
            given: 1,
            already: 0,
            refused: 0,
            apply: true,
            more: true,
            after: null,
            outcomes: [{ id: '5', outcome: 'given' }],
        };
    });
    assert.ok(
        calls.some((q) => q.includes('INSERT INTO addon_ownership_copies'))
    );
    assert.ok(!calls.some((q) => q.includes('UPDATE addon_ownership_jobs')));
    assert.equal(
        await store.run(link.id, job, async () => assert.fail()),
        null
    );
});

for (const code of ['55P03', 'BF001']) {
    it(
        'defers ' + code + ' without failures or repeated warnings',
        async () => {
            const queries: string[] = [];
            let waiting = false;
            const store = new OwnershipStore({
                async query(sql: string, { bind }: { bind: unknown[] }) {
                    queries.push(sql);
                    if (sql.includes('AS stamp')) return [{ ...job, waiting }];
                    if (sql.includes('WITH copies')) return copies;
                    if (sql.includes('UPDATE addon_ownership_jobs')) {
                        assert.equal(bind[4], 86400000);
                        waiting = true;
                    }
                    return [{}];
                },
            } as unknown as Sequelize);
            const logger = createRecordingLogger();
            const w = new FluxerOwnershipWriter(
                {
                    async rows<T extends object>(sql: string) {
                        if (sql.includes('storage_contract'))
                            return [
                                {
                                    installer_version: 2,
                                    column_types: STORAGE.columns,
                                    primary_key: STORAGE.primaryKey,
                                    ownership_layout: ownershipLayout,
                                },
                            ] as unknown as T[];
                        throw { parent: { code } };
                    },
                },
                async () => {}
            );
            const locks = new OwnershipLockLog(() => now.getTime());
            for (let i = 0; i < 2; i++)
                await ownershipPass(store, w, link, true, logger, now, locks);
            assert.equal(waiting, code === 'BF001');
            if (!waiting)
                assert.match(
                    logger.entries[0].message,
                    /lock timeout.*consecutive skips=1/
                );
            assert.ok(!queries.some((q) => q.includes('failures=failures')));
            assert.deepEqual(
                logger.entries.map((e) => e.level),
                ['info']
            );
        }
    );
}

it('cancels before dispatch when the identity link is no longer current', async () => {
    const w = writer(2, []);
    await assert.rejects(
        w.run(copies, async () => {
            assert.equal(w.calls[w.calls.length - 1], 'guard');
            w.calls.push('unlink');
            return false;
        }),
        OwnershipPaused
    );
    assert.deepEqual(w.calls.slice(1), ['guard', 'unlink']);
    assert.ok(!w.calls.some((sql) => sql.includes('give_messages_to_member')));
});

it('counts consecutive lock skips independently and preserves the log cooldown after success', () => {
    const logger = createRecordingLogger();
    let ms = 0;
    const locks = new OwnershipLockLog(() => ms);
    locks.skipped('a', logger);
    locks.skipped('b', logger);
    ms = 599999;
    locks.skipped('a', logger);
    ms++;
    locks.skipped('a', logger);
    locks.reset('a');
    locks.skipped('a', logger);
    ms += 600000;
    locks.skipped('a', logger);
    assert.deepEqual(
        logger.entries.map((e) => e.message.split('=').pop()),
        ['1', '1', '3', '2']
    );
});
const starters = copies.map((c) => ({ ...c, channelId: c.messageId }));
it('batches given and already-owned starters and skips refused starters', async () => {
    const s = setup(starters);
    await s.pass();
    await s.pass();
    assert.deepEqual(s.threadCalls, [{ ids: ['5', '6'], apply: true }]);
    assert.equal(s.outcomes.get('5'), 'given');
});
it('leaves an unlinked Discord starter bot-owned with no OP on relayed replies', async () => {
    const s = setup();
    await s.pass();
    assert.deepEqual(s.threadCalls, []);
});
it('backfills already-owned starters once and bounds retries for webhook-owned posts', async () => {
    const s = setup();
    s.backlog.add('8');
    s.backlog.add('9');
    for (let i = 0; i < 4; i++) await s.pass();
    assert.deepEqual(
        s.threadCalls.map((c) => c.ids),
        [['8', '9'], ['9'], ['9']]
    );
    assert.equal(s.outcomes.get('8'), 'given');
    assert.equal(s.outcomes.get('9'), 'refused');
});
it('previews only owned starters without recording thread outcomes', async () => {
    const s = setup(starters);
    await s.pass(false);
    assert.deepEqual(s.threadCalls, [{ ids: ['6'], apply: false }]);
    assert.equal(s.outcomes.size, 0);
});
it('stops thread backfill on unlink or opt-out', async () => {
    const s = setup();
    s.backlog.add('9');
    s.state.active = false;
    await s.pass();
    s.state.active = true;
    s.state.optOut = true;
    await s.pass();
    assert.deepEqual(s.threadCalls, []);
});
it('checks thread bounds, current link and result shape before accepting ownership', async () => {
    const w = writer(3, [{ thread_id: '7', outcome: 'given' }]);
    const run = (ids: string[], current?: () => Promise<boolean>) =>
        w.instance.giveThreadsToMember('2', '4', ids, true, current);
    await assert.rejects(run(Array(501).fill('5')));
    assert.equal(w.calls.length, 0);
    await assert.rejects(
        run(['7'], async () => false),
        OwnershipPaused
    );
    assert.equal(w.calls[w.calls.length - 1], 'guard');
    await assert.rejects(run(['5']), /Unexpected thread/);
    assert.deepEqual(await run(['7']), [{ thread_id: '7', outcome: 'given' }]);
});

it('requires the extended layout before dispatching a thread transfer', async () => {
    const w = writer(3, [], {
        ...ownershipLayout,
        channels: ['channel_id', 'soft_deleted', 'guild_id'],
    });
    await assert.rejects(
        w.instance.giveThreadsToMember('2', '4', ['7'], true),
        /layout mismatch/
    );
    assert.equal(w.calls.length, 1);
});
it('rejects an eligible thread outcome in apply mode', async () => {
    const w = writer(3, [{ thread_id: '7', outcome: 'eligible' }]);
    await assert.rejects(
        w.instance.giveThreadsToMember('2', '4', ['7'], true),
        /Unexpected thread response/
    );
});
it('excludes fresh starters from the same pass backfill query', async () => {
    const s = setup(starters);
    s.backlog.add('5');
    s.backlog.add('6');
    s.backlog.add('8');
    await s.pass();
    assert.deepEqual(
        s.threadCalls.map((c) => c.ids),
        [['5', '6'], ['8']]
    );
});

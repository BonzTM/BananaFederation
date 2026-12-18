import * as fluxerDb from '../../../src/modules/fluxer-db';
import { ownershipLayout } from '../../../src/modules/fluxer-db/contract';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ModuleContext } from '../../../src/core/modules/host';
import type { NameSyncAddonDeps } from '../../../src/modules/name-sync/module';
import { FluxerNameWriter } from '../../../src/modules/fluxer-db/nameWriter';
import { STORAGE } from '../../../src/modules/fluxer-db/contract';
import { modules } from '../../support/platformFakes';

class Store {
    async retryFailed() {}
    async seed() {}
    async due() {
        return [{ discordUserId: '11' }];
    }
    async isOptedOut() {
        return false;
    }
    async copies() {
        return [];
    }
    async applied() {}
    async threadScope() {
        return { threads: [], hooks: [] };
    }
    async oldestNative() {
        return new Map();
    }
}

function dependencies() {
    const discordClient = Object.assign(new EventEmitter(), {
        guilds: {
            fetch: async () => ({
                members: { fetch: async () => ({ user: { username: 'Sam' } }) },
            }),
        },
    });
    return {
        discordClient,
        fluxerClientRef: { current: { user: { id: '42' } } },
        listGuildLinks: async () => [
            { id: 'link', discordGuildId: '10', fluxerGuildId: '20' },
        ],
    } as unknown as NameSyncAddonDeps;
}

async function start(
    t: TestContext,
    rows: (sql: string) => Promise<unknown[]>,
    options: {
        enabled?: boolean;
        bridge?: string[];
        mode?: () => string;
        candidate?: boolean;
    } = {}
) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { replace, load, logger } = modules(t);
    const root = '../../src/modules/';
    replace(root + 'fluxer-db', {
        ...fluxerDb,
        FluxerNameWriter,
        openFluxerDb: () => ({ rows, close: async () => {} }),
    });
    replace(root + 'name-sync/store', { PostgresNameStore: Store });
    const settings = { direction: 'discord-to-fluxer', mode: 'apply' };
    replace(root + 'guild-sync', {
        PostgresGuildSyncStore: class {
            async loadSettings() {
                return settings;
            }
        },
        resolveMode: () => ({ mode: options.mode?.() ?? 'apply' }),
    });
    const {
        createNameSyncModule,
    }: typeof import('../../../src/modules/name-sync/module') = load(
        root + 'name-sync/module'
    );
    const addon = createNameSyncModule({
        ...dependencies(),
        messageOwnership: options.enabled,
        sequelize: recordBridge(options.bridge ?? [], options.candidate),
    });
    t.after(() => addon.stop());
    await addon.start({
        mode: { mode: 'apply' },
        allowApply: true,
        logger,
    } as unknown as ModuleContext);
    return logger;
}

function observeWrites(t: TestContext) {
    const writes: string[] = [];
    for (const name of [
        'rename',
        'giveWebhookThreads',
        'lowerBuckets',
    ] as const) {
        t.mock.method(FluxerNameWriter.prototype, name, async () => {
            writes.push(name);
            return 0;
        });
    }
    return writes;
}

for (const failure of ['mismatch', 'exception']) {
    it('blocks the scheduled pass on a check ' + failure, async (t) => {
        const writes = observeWrites(t);
        let checks = 0;
        t.mock.method(FluxerNameWriter.prototype, 'check', async () => {
            if (++checks === 1 || checks === 3) return true;
            if (failure === 'exception') throw new Error('check failed');
            return false;
        });
        const logger = await start(t, async () => [{ allowed: true }]);
        t.mock.timers.tick(120_000);
        await setImmediate();
        assert.deepEqual(writes, []);
        assert.equal(checks, 2);
        if (failure === 'exception')
            assert.match(logger.entries[0].message, /Pass failed/);
        t.mock.timers.tick(60_000);
        await setImmediate();
        assert.deepEqual(writes, [
            'rename',
            'giveWebhookThreads',
            'lowerBuckets',
        ]);
    });
}

it('starts during a database outage and retries on the next pass', async (t) => {
    let down = true;
    const calls: string[] = [];
    const logger = await start(t, async (sql) => {
        calls.push(sql);
        if (down)
            throw Object.assign(new Error('private'), {
                original: { code: 'ECONNREFUSED' },
            });
        if (sql.includes('storage_contract'))
            return [
                {
                    installer_version: 1,
                    column_types: STORAGE.columns,
                    primary_key: STORAGE.primaryKey,
                },
            ];
        return [{ changed: 0, allowed: true }];
    });
    assert.equal(calls.length, 1);
    assert.match(logger.entries[0].message, /ECONNREFUSED/);
    assert.doesNotMatch(logger.entries[0].message, /private/);
    // Recovery runs an empty thread probe before the link writes.
    const writes = observeWrites(t);
    down = false;
    t.mock.timers.tick(120_000);
    await setImmediate();
    assert.match(logger.entries[1].message, /storage check passed/);
    assert.deepEqual(writes, [
        'giveWebhookThreads',
        'rename',
        'giveWebhookThreads',
        'lowerBuckets',
    ]);
});

it('logs SQLSTATE without driver messages or untrusted code text', async (t) => {
    const logger = await start(t, async () => {
        throw Object.assign(new Error('postgres://private'), {
            parent: { code: 'postgres://private', message: 'private' },
            original: { code: '42501' },
        });
    });
    assert.match(logger.entries[0].message, /42501/);
    assert.doesNotMatch(logger.entries[0].message, /private/);
});

it('runs the original pass on installer one with ownership off and no ownership queries', async (t) => {
    const calls: string[] = [];
    const writes = observeWrites(t);
    await start(t, async (sql) => {
        calls.push(sql);
        return sql.includes('storage_contract')
            ? [
                  {
                      installer_version: 1,
                      column_types: STORAGE.columns,
                      primary_key: STORAGE.primaryKey,
                  },
              ]
            : [{ allowed: true, changed: 0 }];
    });
    t.mock.timers.tick(120000);
    await setImmediate();
    assert.ok(calls.every((sql) => !sql.includes('give_messages_to_member')));
    assert.deepEqual(writes, [
        'giveWebhookThreads',
        'rename',
        'giveWebhookThreads',
        'lowerBuckets',
    ]);
});

function recordBridge(queries: string[], candidate = false) {
    return {
        transaction: (work: () => Promise<unknown>) => work(),
        async query(sql: string) {
            queries.push(sql);
            if (!candidate) return [];
            if (sql.includes('AS stamp'))
                return [
                    {
                        discordUserId: '3',
                        fluxerUserId: '4',
                        stamp: 'epoch',
                        previewAfter: null,
                        waiting: false,
                    },
                ];
            if (sql.includes('threadOutcome')) return [];
            if (sql.includes('WITH copies'))
                return [{ channelId: '2', messageId: '2' }];
            return [{}];
        },
    } as unknown as NameSyncAddonDeps['sequelize'];
}
function remote(
    calls: string[],
    version = 2,
    available = true,
    threads = true
) {
    return async (sql: string) => {
        calls.push(sql);
        if (sql.includes('storage_contract'))
            return [
                {
                    installer_version: version,
                    column_types: STORAGE.columns,
                    primary_key: STORAGE.primaryKey,
                    ownership_layout: threads
                        ? ownershipLayout
                        : {
                              ...ownershipLayout,
                              channels: [
                                  'channel_id',
                                  'soft_deleted',
                                  'guild_id',
                              ],
                          },
                },
            ];
        if (sql.includes('FROM bananafederation.give_messages'))
            return [{ message_id: '2', outcome: 'eligible' }];
        if (sql.includes('to_regprocedure')) return [{ available, threads }];
        return [{ allowed: true, changed: 0 }];
    };
}
for (const mode of ['apply', 'dry-run']) {
    it(
        'never queries ownership or admits disabled dry runs in ' + mode,
        async (t) => {
            const calls: string[] = [],
                bridge: string[] = [];
            const logger = await start(t, remote(calls), {
                bridge,
                enabled: false,
                mode: () => mode,
            });
            calls.length = 0;
            t.mock.timers.tick(120000);
            await setImmediate();
            assert.ok(!bridge.some((q) => q.includes('addon_ownership')));
            assert.ok(
                !calls.some((q) =>
                    /give_(messages|threads)_to_member|has_function_privilege/.test(
                        q
                    )
                )
            );
            assert.equal(
                calls.some((q) => q.includes('guild_allowed')),
                mode === 'apply'
            );
            assert.ok(
                !logger.entries.some((e) => e.message.includes('failed'))
            );
        }
    );
}
for (const version of [1, 2]) {
    it(
        'keeps names running with one warning for ' +
            (version === 1 ? 'old installer' : 'withdrawn function'),
        async (t) => {
            const calls: string[] = [],
                bridge: string[] = [];
            const logger = await start(t, remote(calls, version, false), {
                bridge,
                enabled: true,
            });
            const writes = observeWrites(t);
            for (const delay of [120000, 60000]) {
                t.mock.timers.tick(delay);
                await setImmediate();
            }
            assert.deepEqual(
                writes,
                Array(2)
                    .fill(['rename', 'giveWebhookThreads', 'lowerBuckets'])
                    .flat()
            );
            assert.equal(
                logger.entries.filter(
                    (e) =>
                        e.level === 'warn' &&
                        /re-run deploy\/fluxer-bridge.sql/i.test(e.message) &&
                        (version === 1 ||
                            e.message.includes('-v message_ownership=on'))
                ).length,
                1
            );
            assert.equal(bridge.length, 0);
        }
    );
}
it('stops a dry run quietly when the kill switch changes before dispatch', async (t) => {
    const calls: string[] = [],
        bridge: string[] = [];
    let reads = 0;
    const logger = await start(t, remote(calls), {
        bridge,
        enabled: true,
        candidate: true,
        mode: () => (++reads === 2 ? 'read-only' : 'dry-run'),
    });
    t.mock.timers.tick(120000);
    await setImmediate();
    assert.ok(reads >= 2);
    assert.ok(bridge.some((q) => q.includes('WITH copies')));
    assert.ok(
        !calls.some((q) => q.includes('FROM bananafederation.give_messages'))
    );
    assert.ok(!bridge.some((q) => q.includes('failures=failures')));
    assert.ok(!logger.entries.some((e) => e.message.includes('failed')));
    t.mock.timers.tick(60000);
    await setImmediate();
    assert.ok(
        calls.some((q) => q.includes('FROM bananafederation.give_messages'))
    );
    assert.ok(
        logger.entries.some((e) => e.message.includes('preview eligible=1'))
    );
});

it('isolates a failed ownership privilege query from other maintenance', async (t) => {
    const calls: string[] = [],
        bridge: string[] = [];
    const query = remote(calls);
    let checks = 0;
    const logger = await start(
        t,
        async (sql) => {
            if (sql.includes('has_function_privilege')) {
                checks++;
                throw new Error('private');
            }
            return query(sql);
        },
        { bridge, enabled: true }
    );
    const writes = observeWrites(t);
    t.mock.timers.tick(120000);
    await setImmediate();
    assert.equal(checks, 1);
    assert.deepEqual(writes, ['rename', 'giveWebhookThreads', 'lowerBuckets']);
    assert.deepEqual(bridge, []);
    assert.ok(!calls.some((sql) => sql.includes('give_messages_to_member')));
    assert.ok(
        logger.entries.some((e) =>
            e.message.includes('Capability check failed')
        )
    );
    assert.doesNotMatch(JSON.stringify(logger.entries), /private/);
});
it('keeps message ownership with the older message-only installer and warns once', async (t) => {
    const calls: string[] = [],
        bridge: string[] = [];
    const logger = await start(t, remote(calls, 3, true, false), {
        bridge,
        enabled: true,
        candidate: true,
        mode: () => 'dry-run',
    });
    for (const delay of [120000, 60000]) {
        t.mock.timers.tick(delay);
        await setImmediate();
    }
    assert.equal(
        calls.filter((sql) =>
            sql.includes('FROM bananafederation.give_messages')
        ).length,
        2
    );
    assert.ok(
        !calls.some((sql) => sql.includes('FROM bananafederation.give_threads'))
    );
    assert.ok(!bridge.some((sql) => sql.includes('threadOutcome')));
    assert.equal(
        logger.entries.filter(
            (e) =>
                e.level === 'warn' &&
                e.message.includes('-v message_ownership=on')
        ).length,
        1
    );
});
it('rechecks the kill switch between message and thread dispatch', async (t) => {
    const calls: string[] = [],
        bridge: string[] = [];
    let stopped = false;
    const query = remote(calls, 3);
    const logger = await start(
        t,
        async (sql) => {
            const rows = await query(sql);
            if (sql.includes('FROM bananafederation.give_messages')) {
                stopped = true;
                return [{ message_id: '2', outcome: 'already' }];
            }
            return rows;
        },
        {
            bridge,
            enabled: true,
            candidate: true,
            mode: () => (stopped ? 'read-only' : 'dry-run'),
        }
    );
    t.mock.timers.tick(120000);
    await setImmediate();
    assert.ok(bridge.some((sql) => sql.includes('threadOutcome')));
    assert.ok(
        !calls.some((sql) => sql.includes('FROM bananafederation.give_threads'))
    );
    assert.ok(!logger.entries.some((e) => e.message.includes('failed')));
});

it('does not consume thread retries across repeated failures to give threads to the bot', async (t) => {
    const calls: string[] = [],
        bridge: string[] = [];
    const query = remote(calls, 3);
    await start(
        t,
        async (sql) => {
            const rows = await query(sql);
            if (sql.includes('FROM bananafederation.give_messages'))
                return [{ message_id: '2', outcome: 'already' }];
            if (sql.includes('FROM bananafederation.give_threads')) return [];
            return rows;
        },
        { enabled: true, candidate: true, bridge }
    );
    let fails = true;
    t.mock.method(
        FluxerNameWriter.prototype,
        'giveWebhookThreads',
        async () => {
            if (fails) throw new Error('timeout');
            return 0;
        }
    );
    for (let i = 0; i < 6; i++) {
        t.mock.timers.tick(i === 0 ? 120000 : 60000);
        await setImmediate();
    }
    assert.equal(
        calls.filter((sql) =>
            sql.includes('FROM bananafederation.give_messages')
        ).length,
        6
    );
    assert.ok(!bridge.some((sql) => sql.includes('threadOutcome')));
    fails = false;
    t.mock.timers.tick(60000);
    await setImmediate();
    assert.equal(
        calls.filter((sql) =>
            sql.includes('FROM bananafederation.give_threads')
        ).length,
        1
    );
});

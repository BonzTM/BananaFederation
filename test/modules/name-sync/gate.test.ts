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
    rows: (sql: string) => Promise<unknown[]>
) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { replace, load, logger } = modules(t);
    const root = '../../src/modules/';
    replace(root + 'fluxer-db', {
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
        resolveMode: () => ({ mode: 'apply' }),
    });
    const {
        createNameSyncModule,
    }: typeof import('../../../src/modules/name-sync/module') = load(
        root + 'name-sync/module'
    );
    const addon = createNameSyncModule(dependencies());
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

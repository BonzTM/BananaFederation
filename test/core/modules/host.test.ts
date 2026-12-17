import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { ModulesConfig } from '../../../src/core/config/modules';
import {
    ModuleHost,
    DEFAULT_STOP_TIMEOUT_MS,
    MAX_MODULES,
    createEnabledModules,
    type FeatureModule,
    type ModuleRegistration,
} from '../../../src/core/modules/host';
import { Sequelize } from 'sequelize';
import {
    initModuleDatabase,
    startModules,
} from '../../../src/core/modules/start';
import { IsolationBoundary } from '../../../src/core/modules/isolation';
import { ModeController } from '../../../src/core/modules/mode';
import { createRecordingLogger } from '../../support/fakes';

const ALL_ON: ModulesConfig = {
    enabled: true,
    guildSync: true,
    history: true,
    identity: true,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
};

function fakeAddon(
    name: string,
    behaviour: Partial<FeatureModule> = {}
): FeatureModule & {
    calls: string[];
} {
    const calls: string[] = [];
    return {
        name,
        calls,
        start: behaviour.start ?? (async () => void calls.push('start')),
        stop: behaviour.stop ?? (async () => void calls.push('stop')),
    };
}

function context() {
    const mode = new ModeController('dry-run');
    const logger = createRecordingLogger();
    return {
        mode,
        logger,
        boundary: new IsolationBoundary(mode, logger),
        allowApply: false,
    };
}

function registrations(
    create: () => FeatureModule
): readonly ModuleRegistration[] {
    return [
        { key: 'guildSync', enabled: (config) => config.guildSync, create },
        { key: 'history', enabled: (config) => config.history },
        { key: 'identity', enabled: (config) => config.identity },
    ];
}

describe('createEnabledModules', () => {
    it('rejects too many registrations before selection', () => {
        const entries = Array.from({ length: MAX_MODULES + 1 }, (_, i) => ({
            key: String(i),
            enabled: () => false,
        }));
        assert.throws(() => createEnabledModules(ALL_ON, entries), {
            message: `At most ${MAX_MODULES} add-ons are supported, got ${entries.length}`,
        });
    });

    it('returns implemented add-ons and lists the missing ones', () => {
        const { addons, missing } = createEnabledModules(
            ALL_ON,
            registrations(() => fakeAddon('guild-sync'))
        );
        assert.deepEqual(
            addons.map((addon) => addon.name),
            ['guild-sync']
        );
        assert.deepEqual(missing, ['history', 'identity']);
    });

    it('skips add-ons that are switched off', () => {
        const { addons, missing } = createEnabledModules(
            { ...ALL_ON, guildSync: false, history: false, identity: false },
            registrations(() => fakeAddon('guild-sync'))
        );
        assert.equal(addons.length, 0);
        assert.equal(missing.length, 0);
    });
});

describe('AddonHost', () => {
    it('rejects too many add-ons', () => {
        const addons = Array.from({ length: MAX_MODULES + 1 }, (_, i) =>
            fakeAddon(String(i))
        );
        assert.throws(() => new ModuleHost(addons, context()), {
            message: `At most ${MAX_MODULES} add-ons are supported, got ${addons.length}`,
        });
    });

    it('rejects duplicate add-on names', () => {
        assert.throws(
            () => new ModuleHost([fakeAddon('a'), fakeAddon('a')], context()),
            /unique/
        );
    });

    it('starts the others when one start fails, and trips read-only', async () => {
        const ctx = context();
        const good = fakeAddon('good');
        const bad = fakeAddon('bad', {
            start: async () => {
                throw new Error('boom');
            },
        });
        const host = new ModuleHost([bad, good], ctx);
        const report = await host.startAll();
        assert.deepEqual(report, { started: ['good'], failed: ['bad'] });
        assert.equal(ctx.mode.mode, 'read-only');
    });

    it('stops started add-ons in reverse order, once', async () => {
        const order: string[] = [];
        const make = (name: string) =>
            fakeAddon(name, { stop: async () => void order.push(name) });
        const host = new ModuleHost([make('a'), make('b')], context());
        await host.startAll();
        await host.stopAll();
        await host.stopAll();
        assert.deepEqual(order, ['b', 'a']);
    });

    it('gives up on a stop that hangs', async () => {
        const ctx = context();
        const hung = fakeAddon('hung', { stop: () => new Promise(() => {}) });
        const host = new ModuleHost([hung], ctx, 20);
        await host.startAll();
        await host.stopAll();
        assert.equal(ctx.mode.mode, 'read-only');
    });

    it('stops every add-on within one shared deadline', async () => {
        const ctx = context();
        const hang = () => new Promise<void>(() => {});
        const asked: string[] = [];
        const make = (name: string) =>
            fakeAddon(name, {
                stop: () => {
                    asked.push(name);
                    return hang();
                },
            });
        const host = new ModuleHost([make('a'), make('b'), make('c')], ctx, 40);
        await host.startAll();
        const started = Date.now();
        await host.stopAll();
        const took = Date.now() - started;
        // Three hung add-ons share 40 ms instead of taking 40 ms each.
        assert.ok(took < 100, `took ${took} ms`);
        assert.deepEqual(asked, ['c', 'b', 'a']);
    });

    it('fits the default deadline inside Docker grace', () => {
        assert.ok(DEFAULT_STOP_TIMEOUT_MS < 10_000);
    });
});

describe('startAddons', () => {
    it('never creates or starts a disabled registration', async (t) => {
        const addon = fakeAddon('disabled');
        const create = t.mock.fn(() => addon);
        const handle = await startModules(ALL_ON, createRecordingLogger(), [
            { key: 'disabled', enabled: () => false, create },
        ]);
        assert.ok(handle);
        assert.equal(create.mock.callCount(), 0);
        assert.deepEqual(addon.calls, []);
        await handle.stop();
    });

    it('does nothing when add-ons are disabled', async () => {
        const logger = createRecordingLogger();
        const factory = () => fakeAddon('guild-sync');
        const handle = await startModules(
            { ...ALL_ON, enabled: false },
            logger,
            registrations(factory)
        );
        assert.equal(handle, null);
    });

    it('starts enabled add-ons and stops them through the handle', async () => {
        const logger = createRecordingLogger();
        const addon = fakeAddon('guild-sync');
        const handle = await startModules(
            { ...ALL_ON, history: false, identity: false },
            logger,
            registrations(() => addon)
        );
        assert.ok(handle);
        assert.equal(handle.degraded(), false);
        assert.equal(handle.stopping(), false);
        const pending = handle.stop();
        assert.equal(handle.stopping(), true);
        await pending;
        assert.deepEqual(addon.calls, ['start', 'stop']);
    });
});

describe('startAddons after startup problems', () => {
    const sqlite = new Sequelize({
        dialect: 'sqlite',
        storage: ':memory:',
        logging: false,
    });
    after(() => sqlite.close());

    it('reports that add-ons are disabled', async () => {
        const logger = createRecordingLogger();
        const handle = await startModules(
            { ...ALL_ON, enabled: false },
            logger,
            []
        );
        assert.equal(handle, null);
        assert.ok(
            logger.entries.some(
                (e) =>
                    e.level === 'info' &&
                    e.message.includes('Add-ons are disabled')
            )
        );
    });

    it('reports missing or failed add-ons even in intentional read-only mode', async () => {
        const config = { ...ALL_ON, initialMode: 'read-only' as const };
        const logger = createRecordingLogger();
        const handle = await startModules(
            config,
            logger,
            registrations(() =>
                fakeAddon('guild-sync', {
                    start: async () => {
                        throw new Error('failed');
                    },
                })
            )
        );
        assert.ok(handle);
        assert.ok(handle.degraded());
        assert.deepEqual(
            logger.entries
                .filter((entry) => entry.level === 'warn')
                .map((entry) => entry.message),
            [
                '[addons] history is enabled but not implemented yet',
                '[addons] identity is enabled but not implemented yet',
            ]
        );
        await handle.stop();
    });

    it('keeps add-ons off after a failed migration', async () => {
        const logger = createRecordingLogger();
        // SQLite makes the add-on migrations fail.
        const state = await initModuleDatabase(ALL_ON, sqlite, logger);
        assert.equal(state, 'failed');
        const addon = fakeAddon('guild-sync');
        const handle = await startModules(
            ALL_ON,
            logger,
            registrations(() => addon)
        );
        assert.equal(handle, null);
        assert.deepEqual(addon.calls, []);
        assert.ok(
            logger.entries.some((e) => /migrations failed/.test(e.message))
        );
        // Reset the module state for other tests in this file.
        await initModuleDatabase({ ...ALL_ON, enabled: false }, sqlite, logger);
    });
});

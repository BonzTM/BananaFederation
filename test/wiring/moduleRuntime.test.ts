import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, type TestContext } from 'node:test';
import type { FidelityRef } from '../../src/modules/relay';
import type { RelayServices } from '../../src/wiring/relayPayloads';
import { modules } from '../support/platformFakes';
import { root } from '../support/mainFakes';

function guildRuntime(t: TestContext) {
    const { replace, load } = modules(t);
    replace(root + 'core/config/env', {
        MODULES: {
            enabled: true,
            guildSync: true,
            initialMode: 'dry-run',
            excludedChannels: new Set(),
        },
    });
    replace(root + 'core/db/sequelize', {});
    replace(root + 'core/db/moduleMigrator', {});
    replace(root + 'core/modules/shutdown', {
        registerModuleShutdown: () => {},
    });
    replace(root + 'wiring/commands', {});
    const guild = root + 'modules/guild-sync';
    replace(guild, {
        ...load(guild),
        createGuildSyncModule: () => ({
            name: 'guild-sync',
            start: async () => {},
            stop: async () => {},
        }),
    });
    const runtime: typeof import('../../src/wiring/moduleRuntime') = load(
        root + 'wiring/moduleRuntime'
    );
    return runtime.configureModules();
}

it('passes the services rendering reference through the bridge and registry to relay extras', async (t) => {
    const fidelityRef: FidelityRef = { current: null };
    const runtime = guildRuntime(t);
    const handle = await runtime.start({
        fidelityRef,
        discordClient: new EventEmitter(),
        fluxerClientRef: { current: null },
        linkService: {},
    } as unknown as RelayServices);
    assert.ok(handle);
    try {
        assert.equal(handle.degraded(), false);
        assert.ok(fidelityRef.current);
    } finally {
        await handle.stop();
    }
    assert.equal(fidelityRef.current, null);
});

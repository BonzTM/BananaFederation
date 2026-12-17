import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ModulesConfig } from '../../src/core/config/modules';
import { moduleRegistrations, type ModuleDeps } from '../../src/wiring/modules';

const off: ModulesConfig = {
    enabled: true,
    guildSync: false,
    history: false,
    identity: false,
    archive: false,
    nameSync: false,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
};
const keys = ['guildSync', 'history', 'identity', 'archive', 'nameSync'];
const deps = {} as ModuleDeps;

it('registers exactly the five add-ons in start order', () => {
    const registrations = moduleRegistrations(deps, off);
    assert.deepEqual(
        registrations.map(({ key }) => key),
        keys
    );
});

const fluxerDb = {
    host: 'localhost',
    port: 5432,
    database: 'test',
    user: 'test',
    password: '',
};

it('checks each module switch and storage prerequisite independently', () => {
    for (const key of [undefined, ...keys]) {
        const config = key ? { ...off, [key]: true } : off;
        const enabled = moduleRegistrations(deps, config)
            .filter((entry) => entry.enabled(config))
            .map((entry) => entry.key);
        assert.deepEqual(enabled, key ? [key] : []);
    }

    for (const settings of [
        {},
        { archiveDir: '' },
        { archiveDir: '/archive' },
        { fluxerDb },
        { archiveDir: '/archive', fluxerDb },
    ]) {
        const config: ModulesConfig = { ...off, ...settings };
        const registrations = moduleRegistrations(deps, config);
        const hasFactory = (key: string) =>
            typeof registrations.find((entry) => entry.key === key)?.create ===
            'function';
        assert.equal(hasFactory('archive'), !!config.archiveDir);
        assert.equal(hasFactory('nameSync'), !!config.fluxerDb);
    }
});

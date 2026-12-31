import assert from 'node:assert/strict';
import { it } from 'node:test';
import { VoiceTracker } from '../../src/modules/afk-mover';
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
const keys = [
    'guildSync',
    'history',
    'identity',
    'archive',
    'nameSync',
    'afkMover',
];
const deps = {} as ModuleDeps;

it('registers exactly the six add-ons in start order', () => {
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

it('builds the AFK mover only with its settings and the voice tracker', () => {
    const afk = {
        channelId: '1',
        timeoutMs: 1,
        excludedChannels: new Set<string>(),
        dryRun: true,
    };
    const voiceTracker = new VoiceTracker(Date.now);
    for (const [settings, tracker, expected] of [
        [undefined, voiceTracker, false],
        [afk, undefined, false],
        [afk, voiceTracker, true],
    ] as const) {
        const entry = moduleRegistrations(
            { ...deps, voiceTracker: tracker },
            {
                ...off,
                afkMover: true,
                afk: settings,
            }
        ).find(({ key }) => key === 'afkMover');
        assert.equal(typeof entry?.create === 'function', expected);
    }
});

import { modules } from '../support/platformFakes';
for (const enabled of [false, true]) {
    it(
        'wires the confirmation notice and link seeding with ownership ' +
            enabled,
        (t) => verifyHook(t, enabled)
    );
}
async function verifyHook(
    t: import('node:test').TestContext,
    enabled: boolean
) {
    const { replace, load } = modules(t);
    const queries: string[] = [];
    const fixture = {
        sequelize: {
            async query(sql: string) {
                queries.push(sql);
            },
        },
        listGuildLinks: async () => [{ id: 'link' }],
    } as unknown as ModuleDeps;
    replace('../../src/modules/identity', {
        createIdentityModule: (input: unknown) => input,
    });
    const wiring: typeof import('../../src/wiring/modules') = load(
        '../../src/wiring/modules'
    );
    const identity = wiring
        .moduleRegistrations(fixture, {
            ...off,
            identity: true,
            messageOwnership: enabled,
        })
        .find((m) => m.key === 'identity')
        ?.create?.() as unknown as import('../../src/modules/identity/module').IdentityDeps;
    assert.equal(
        identity.linkNotice,
        enabled ? wiring.ownershipNotice : undefined
    );
    if (enabled) assert.match(identity.linkNotice ?? '', /if.*transfer/i);
    await identity.onAccountLinked?.({ discordUserId: '1', fluxerUserId: '2' });
    assert.equal(
        queries.some((q) => q.includes('addon_ownership_jobs')),
        enabled
    );
}

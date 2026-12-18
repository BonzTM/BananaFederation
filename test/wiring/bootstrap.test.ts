import { parseConfig } from '../../src/core/config/config';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GatewayIntentBits, Partials } from 'discord.js';
import type { Sequelize } from 'sequelize';
import {
    createModuleBootstrap,
    type ModuleLinkService,
    type ModuleRuntime,
    type AddonBootstrapDeps,
    type ProcessHooks,
} from '../../src/wiring/bootstrap';
import type { DiscordCommandFactory } from '../../src/wiring/commands';
import type { BridgePorts, ModuleDeps } from '../../src/wiring/modules';
import type { RelayServices } from '../../src/wiring/relayPayloads';
import { createRecordingLogger } from '../support/fakes';

const GUILD_SYNC_ON = {
    BF_ADDONS_ENABLED: 'true',
    BF_DB_DIALECT: 'postgres',
    BF_ADDON_GUILD_SYNC: 'true',
};

const fakeSequelize = { name: 'sequelize' } as unknown as Sequelize;

const linkService: ModuleLinkService = {
    getAllGuildLinks: async () => [],
    getGuildLinkForDiscordGuild: async () => null,
    getChannelLinkByDiscordChannelId: async (id: string) =>
        (id === 'linked' ? {} : null) as Awaited<
            ReturnType<ModuleLinkService['getChannelLinkByDiscordChannelId']>
        >,
};

const services = {
    fidelityRef: { current: null },
    discordClient: { name: 'discord' },
    fluxerClientRef: { current: null },
    linkService,
    webhookService: {},
    discordEntityResolver: {},
    fluxerEntityResolver: {},
} as unknown as RelayServices;

interface Harness {
    deps: AddonBootstrapDeps;
    calls: string[];
    signals: Map<string, () => void>;
    exits: number[];
    kills: string[];
    registrationDeps: ModuleDeps[];
    logger: ReturnType<typeof createRecordingLogger>;
}

function fakeRuntime(
    calls: string[],
    registrationDeps: ModuleDeps[],
    stop: () => Promise<void>,
    started: boolean
): ModuleRuntime {
    return {
        initModuleDatabase: async (config, sequelize) => {
            assert.equal(sequelize, fakeSequelize);
            calls.push(`db:${config.enabled}`);
            return config.enabled ? 'ready' : 'off';
        },
        moduleDiscordCommands: (
            config,
            deps
        ): Record<string, DiscordCommandFactory> => {
            calls.push('commands');
            if (!config.guildSync) return {};
            return { sync: (): never => deps as never };
        },
        createBridge: (provided) => {
            assert.equal(provided, services);
            calls.push('bridge');
            return {} as BridgePorts;
        },
        moduleRegistrations: (deps) => {
            calls.push('registrations');
            registrationDeps.push(deps);
            return [];
        },
        startModules: async () => {
            calls.push('start');
            return started
                ? { stop, degraded: () => false, stopping: () => false }
                : null;
        },
    };
}

function harness(
    env: Record<string, string>,
    options: {
        stop?: () => Promise<void>;
        started?: boolean;
        calls?: string[];
    } = {}
): Harness {
    const parsed = parseConfig(
        { ...env, BF_FLUXER_TOKEN: 'fake', BF_DISCORD_TOKEN: 'fake' },
        () => assert.fail()
    );
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.problems.join());
    const calls = options.calls ?? [];
    const signals = new Map<string, () => void>();
    const exits: number[] = [];
    const kills: string[] = [];
    const registrationDeps: ModuleDeps[] = [];
    const logger = createRecordingLogger();
    const processHooks: ProcessHooks = {
        pid: 42,
        once: (signal, listener) => void signals.set(signal, listener),
        kill: (_pid, signal) => void kills.push(signal),
        exit: (code) => void exits.push(code),
    };
    const stop = options.stop ?? (async () => void calls.push('stop'));
    return {
        calls,
        signals,
        exits,
        kills,
        registrationDeps,
        logger,
        deps: {
            modules: parsed.config.MODULES,
            catchUp: parsed.config.CATCH_UP,
            sequelize: fakeSequelize,
            logger,
            commandPrefix: '!b ',
            discordOwnerId: 'owner',
            runtime: fakeRuntime(
                calls,
                registrationDeps,
                stop,
                options.started ?? false
            ),
            processHooks,
        },
    };
}

/** Lets the shutdown promise chain settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('createAddonBootstrap', () => {
    it('throws on a bad add-on setting before anything runs', () => {
        const calls: string[] = [];
        assert.throws(
            () => harness({ BF_ADDONS_ENABLED: 'maybe' }, { calls }),
            /BF_ADDONS_ENABLED/
        );
        assert.deepEqual(calls, []);
    });

    it('adds nothing to the Discord client when add-ons are off', async () => {
        const h = harness({});
        const bootstrap = createModuleBootstrap(h.deps);
        await bootstrap.initDatabase();
        const extension = bootstrap.discordExtension(linkService);
        assert.deepEqual(extension, {
            intents: [],
            partials: [],
            commands: {},
        });
        assert.deepEqual(h.calls, ['db:false', 'commands']);
    });

    it('adds guild-sync intents, partials and the sync command', () => {
        const bootstrap = createModuleBootstrap(harness(GUILD_SYNC_ON).deps);
        const extension = bootstrap.discordExtension(linkService);
        assert.ok(
            extension.intents.includes(GatewayIntentBits.GuildMessageReactions)
        );
        assert.deepEqual(extension.partials, [
            Partials.Reaction,
            Partials.User,
        ]);
        assert.deepEqual(Object.keys(extension.commands), ['sync']);
    });

    it('passes link lookups and settings to the command factory', async () => {
        const bootstrap = createModuleBootstrap(harness(GUILD_SYNC_ON).deps);
        const { commands } = bootstrap.discordExtension(linkService);
        const deps = commands.sync(services.discordClient) as unknown as {
            discordOwnerId: string;
            isChannelLinked: (id: string) => Promise<boolean>;
        };
        assert.equal(deps.discordOwnerId, 'owner');
        assert.equal(await deps.isChannelLinked('linked'), true);
        assert.equal(await deps.isChannelLinked('other'), false);
    });
});

describe('AddonBootstrap.start', () => {
    it('builds the bridge, then the registrations, then starts', async () => {
        const h = harness(GUILD_SYNC_ON, { started: true });
        await createModuleBootstrap(h.deps).start(services);
        assert.deepEqual(h.calls, ['bridge', 'registrations', 'start']);
        const [deps] = h.registrationDeps;
        assert.equal(deps.discordClient, services.discordClient);
        assert.equal(deps.fluxerClientRef, services.fluxerClientRef);
        assert.equal(deps.commandPrefix, '!b ');
        assert.equal(deps.sequelize, fakeSequelize);
        assert.equal(await deps.isChannelLinked('linked'), true);
    });

    it('registers no signal handlers when no add-ons started', async () => {
        const h = harness({}, { started: false });
        await createModuleBootstrap(h.deps).start(services);
        assert.equal(h.signals.size, 0);
    });

    it('stops the add-ons, then ends by the same signal', async () => {
        const h = harness(GUILD_SYNC_ON, { started: true });
        await createModuleBootstrap(h.deps).start(services);
        assert.deepEqual([...h.signals.keys()], ['SIGTERM', 'SIGINT']);
        h.signals.get('SIGTERM')?.();
        await settle();
        assert.deepEqual(h.calls.slice(-1), ['stop']);
        assert.deepEqual(h.kills, ['SIGTERM']);
        assert.ok(
            h.logger.entries.some(
                (e) => e.message === 'SIGTERM received, stopping add-ons'
            )
        );
    });

    it('logs a failed stop and still ends', async () => {
        const failure = new Error('stop failed');
        const h = harness(GUILD_SYNC_ON, {
            started: true,
            stop: async () => {
                throw failure;
            },
        });
        await createModuleBootstrap(h.deps).start(services);
        h.signals.get('SIGINT')?.();
        await settle();
        assert.deepEqual(h.kills, ['SIGINT']);
        const logged = h.logger.entries.find((e) => e.level === 'error');
        assert.equal(logged?.message, 'Add-on shutdown error:');
        assert.deepEqual(logged?.meta, [failure]);
    });

    it('lets a start failure reach the caller', async () => {
        const h = harness(GUILD_SYNC_ON);
        h.deps.runtime.startModules = async () => {
            throw new Error('boom');
        };
        await assert.rejects(createModuleBootstrap(h.deps).start(services), {
            message: 'boom',
        });
        assert.equal(h.signals.size, 0);
    });
});

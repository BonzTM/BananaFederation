import type { Sequelize } from 'sequelize';
import type { GatewayIntentBits, Partials } from 'discord.js';
import { StatusSignal } from '../modules/guild-sync';
import { ThreadResetPort } from '../modules/guild-sync';
import type { RelayServices } from '../guild-sync/relayBridge';
import type { LinkService } from '../modules/links';
import type { AddonCommandDeps, DiscordCommandFactory } from './commands';
import { parseCatchUpConfig, type CatchUpConfig } from '../core/config/catchUp';
import {
    requireModulesConfig,
    type ModulesConfig,
} from '../core/config/modules';
import type { ModuleFactories } from '../core/modules/host';
import type { ModuleDeps } from './modules';
import type { ModulesHandle } from '../core/modules/start';
import {
    moduleDiscordIntents,
    moduleDiscordPartials,
} from '../core/modules/intents';
import {
    registerModuleShutdown,
    type ShutdownProcess,
} from '../core/modules/shutdown';
import type { ModuleLogger } from '../core/modules/isolation';

/**
 * Add-on startup is split into four calls from src/main.ts.
 * The relay's file only creates the bootstrap, runs its database step, hands
 * its Discord extension to startDiscordClient and starts it once both
 * clients run. src/wiring/moduleRuntime.ts wires the real dependencies; this file
 * takes them as arguments so it stays testable without BananaFederation's env.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** The link lookups the add-ons read from the relay's LinkService. */
export type ModuleLinkService = Pick<
    LinkService,
    | 'getAllGuildLinks'
    | 'getGuildLinkForDiscordGuild'
    | 'getChannelLinkByDiscordChannelId'
>;

/** What the enabled add-ons add to the relay's Discord client. */
export interface DiscordClientExtension {
    readonly intents: GatewayIntentBits[];
    readonly partials: Partials[];
    readonly commands: Readonly<Record<string, DiscordCommandFactory>>;
}

/** The add-on functions the bootstrap calls. Tests replace them. */
export interface ModuleRuntime {
    initModuleDatabase(
        config: ModulesConfig,
        sequelize: Sequelize,
        logger: ModuleLogger
    ): Promise<unknown>;
    moduleDiscordCommands(
        config: ModulesConfig,
        deps: AddonCommandDeps
    ): Readonly<Record<string, DiscordCommandFactory>>;
    createBridge(services: RelayServices): ModuleDeps['bridge'];
    moduleFactories(deps: ModuleDeps, config: ModulesConfig): ModuleFactories;
    startModules(
        config: ModulesConfig,
        logger: ModuleLogger,
        factories: ModuleFactories
    ): Promise<ModulesHandle | null>;
}

/** The process calls the shutdown handler needs. */
/** The process calls shutdown makes (see shutdown.ts); `process` fits. */
export type ProcessHooks = ShutdownProcess;

export interface AddonBootstrapDeps {
    readonly env: Env;
    readonly sequelize: Sequelize;
    readonly logger: ModuleLogger;
    readonly commandPrefix: string;
    readonly discordOwnerId: string | null;
    readonly runtime: ModuleRuntime;
    readonly processHooks: ProcessHooks;
}

export interface ModuleBootstrap {
    readonly config: ModulesConfig;
    /** Prepares the add-on tables. A failed migration keeps add-ons off. */
    initDatabase(): Promise<void>;
    /** The intents, partials and commands for startDiscordClient. */
    discordExtension(linkService: ModuleLinkService): DiscordClientExtension;
    /** Starts the add-ons and stops them on SIGTERM or SIGINT. */
    start(services: RelayServices): Promise<ModulesHandle | null>;
}

/** True when the Discord channel is part of a channel link. */
function channelLinkCheck(
    linkService: ModuleLinkService
): (discordChannelId: string) => Promise<boolean> {
    return async (id) =>
        (await linkService.getChannelLinkByDiscordChannelId(id)) !== null;
}

/** Made once at startup, shared by the `sync` command and guild-sync. */
interface SharedPorts {
    readonly statusSignal: StatusSignal;
    readonly threadReset: ThreadResetPort;
}

function buildDiscordExtension(
    deps: AddonBootstrapDeps,
    config: ModulesConfig,
    linkService: ModuleLinkService,
    shared: SharedPorts
): DiscordClientExtension {
    return {
        intents: moduleDiscordIntents(config),
        partials: moduleDiscordPartials(config),
        commands: deps.runtime.moduleDiscordCommands(config, {
            sequelize: deps.sequelize,
            findGuildLink: (id) => linkService.getGuildLinkForDiscordGuild(id),
            discordOwnerId: deps.discordOwnerId,
            isChannelLinked: channelLinkCheck(linkService),
            statusSignal: shared.statusSignal,
            threadReset: shared.threadReset,
        }),
    };
}

async function startConfiguredAddons(
    deps: AddonBootstrapDeps,
    config: ModulesConfig,
    services: RelayServices,
    shared: SharedPorts
): Promise<ModulesHandle | null> {
    const { runtime, logger } = deps;
    const addons = await runtime.startModules(
        config,
        logger,
        runtime.moduleFactories(
            {
                discordClient: services.discordClient,
                fluxerClientRef: services.fluxerClientRef,
                listGuildLinks: () => services.linkService.getAllGuildLinks(),
                isChannelLinked: channelLinkCheck(services.linkService),
                commandPrefix: deps.commandPrefix,
                sequelize: deps.sequelize,
                bridge: runtime.createBridge(services),
                statusSignal: shared.statusSignal,
                threadReset: shared.threadReset,
                catchUp: threadCatchUpConfig(deps.env),
            },
            config
        )
    );
    if (addons) registerModuleShutdown(addons, logger, deps.processHooks);
    return addons;
}

/**
 * BF_RELAY_CATCH_UP* for thread catch-up. The relay's start already
 * refused a bad value (src/modules/relay/catchUp/runtime.ts), so one here means
 * off.
 */
function threadCatchUpConfig(env: Env): CatchUpConfig | undefined {
    const result = parseCatchUpConfig(env);
    return result.ok ? result.config : undefined;
}

/**
 * Reads the add-on settings. Throws on a bad setting, so call it before
 * anything else runs: startup then fails exactly as it did before.
 */
export function createModuleBootstrap(
    deps: AddonBootstrapDeps
): ModuleBootstrap {
    const config = requireModulesConfig(deps.env);
    // Shared by the `sync` command and the add-ons, which start later.
    const shared: SharedPorts = {
        statusSignal: new StatusSignal(),
        threadReset: new ThreadResetPort(),
    };
    return {
        config,
        initDatabase: async () => {
            await deps.runtime.initModuleDatabase(
                config,
                deps.sequelize,
                deps.logger
            );
        },
        discordExtension: (linkService) =>
            buildDiscordExtension(deps, config, linkService, shared),
        start: (services) =>
            startConfiguredAddons(deps, config, services, shared),
    };
}

import type { Sequelize } from 'sequelize';
import type { GatewayIntentBits, Partials } from 'discord.js';
import { HistoryRecovery } from '../history/recovery/service';
import { fluxerReader } from '../relay-extras/copyReview/client';
import { StatusSignal } from '../guild-sync/statusSignal';
import { ThreadResetPort } from '../guild-sync/threadResetJob';
import type { RelayServices } from '../guild-sync/relayBridge';
import type { LinkService } from '../services/LinkService';
import type { AddonCommandDeps, DiscordCommandFactory } from './commands';
import {
    parseCatchUpConfig,
    type CatchUpConfig,
} from '../relay-extras/catchUp/config';
import { requireAddonConfig, type AddonConfig } from './config';
import type { AddonFactories } from './host';
import type { AddonDeps, AddonsHandle } from './index';
import { addonDiscordIntents, addonDiscordPartials } from './intents';
import { registerAddonShutdown, type ShutdownProcess } from './shutdown';
import type { AddonLogger } from './isolation';

/**
 * Add-on startup is split into four calls from src/index.ts.
 * The relay's file only creates the bootstrap, runs its database step, hands
 * its Discord extension to startDiscordClient and starts it once both
 * clients run. src/addons/runtime.ts wires the real dependencies; this file
 * takes them as arguments so it stays testable without BananaFederation's env.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** The link lookups the add-ons read from the relay's LinkService. */
export type AddonLinkService = Pick<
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
export interface AddonRuntime {
    initAddonDatabase(
        config: AddonConfig,
        sequelize: Sequelize,
        logger: AddonLogger
    ): Promise<unknown>;
    addonDiscordCommands(
        config: AddonConfig,
        deps: AddonCommandDeps
    ): Readonly<Record<string, DiscordCommandFactory>>;
    createBridge(services: RelayServices): AddonDeps['bridge'];
    addonFactories(deps: AddonDeps, config: AddonConfig): AddonFactories;
    startAddons(
        config: AddonConfig,
        logger: AddonLogger,
        factories: AddonFactories
    ): Promise<AddonsHandle | null>;
}

/** The process calls the shutdown handler needs. */
/** The process calls shutdown makes (see shutdown.ts); `process` fits. */
export type ProcessHooks = ShutdownProcess;

export interface AddonBootstrapDeps {
    readonly env: Env;
    readonly sequelize: Sequelize;
    readonly logger: AddonLogger;
    readonly commandPrefix: string;
    readonly discordOwnerId: string | null;
    readonly runtime: AddonRuntime;
    readonly processHooks: ProcessHooks;
}

export interface AddonBootstrap {
    readonly config: AddonConfig;
    /** Prepares the add-on tables. A failed migration keeps add-ons off. */
    initDatabase(): Promise<void>;
    /** The intents, partials and commands for startDiscordClient. */
    discordExtension(linkService: AddonLinkService): DiscordClientExtension;
    /** Starts the add-ons and stops them on SIGTERM or SIGINT. */
    start(services: RelayServices): Promise<AddonsHandle | null>;
}

/** True when the Discord channel is part of a channel link. */
function channelLinkCheck(
    linkService: AddonLinkService
): (discordChannelId: string) => Promise<boolean> {
    return async (id) =>
        (await linkService.getChannelLinkByDiscordChannelId(id)) !== null;
}

/** Made once at startup, shared by the `sync` command and guild-sync. */
interface SharedPorts {
    readonly statusSignal: StatusSignal;
    readonly threadReset: ThreadResetPort;
    readonly recovery?: HistoryRecovery;
}

function buildDiscordExtension(
    deps: AddonBootstrapDeps,
    config: AddonConfig,
    linkService: AddonLinkService,
    shared: SharedPorts
): DiscordClientExtension {
    return {
        intents: addonDiscordIntents(config),
        partials: addonDiscordPartials(config),
        commands: deps.runtime.addonDiscordCommands(config, {
            sequelize: deps.sequelize,
            findGuildLink: (id) => linkService.getGuildLinkForDiscordGuild(id),
            discordOwnerId: deps.discordOwnerId,
            isChannelLinked: channelLinkCheck(linkService),
            statusSignal: shared.statusSignal,
            threadReset: shared.threadReset,
            recovery: shared.recovery,
        }),
    };
}

async function startConfiguredAddons(
    deps: AddonBootstrapDeps,
    config: AddonConfig,
    services: RelayServices,
    shared: SharedPorts
): Promise<AddonsHandle | null> {
    const { runtime, logger } = deps;
    const addons = await runtime.startAddons(
        config,
        logger,
        runtime.addonFactories(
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
                recovery: shared.recovery,
                catchUp: threadCatchUpConfig(deps.env),
            },
            config
        )
    );
    if (addons) registerAddonShutdown(addons, logger, deps.processHooks);
    return addons;
}

/**
 * BF_RELAY_CATCH_UP* for thread catch-up. The relay's start already
 * refused a bad value (relay-extras/catchUp/runtime.ts), so one here means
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
export function createAddonBootstrap(deps: AddonBootstrapDeps): AddonBootstrap {
    const config = requireAddonConfig(deps.env);
    // Shared by the `sync` command and the add-ons, which start later.
    const shared: SharedPorts = {
        statusSignal: new StatusSignal(),
        threadReset: new ThreadResetPort(),
        recovery:
            config.historyRecovery &&
            config.guildSync &&
            config.history &&
            config.allowApply
                ? new HistoryRecovery(
                      deps.sequelize,
                      config.historyRecovery,
                      () => fluxerReader(deps.env),
                      Date.now
                  )
                : undefined,
    };
    return {
        config,
        initDatabase: async () => {
            await deps.runtime.initAddonDatabase(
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

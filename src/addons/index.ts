import type { Sequelize } from 'sequelize';
import {
    DEFAULT_ARCHIVE_MIN_FREE_GB,
    type AddonConfig,
} from '../core/config/modules';
import {
    initAddonDatabase as migrateAddonDatabase,
    type AddonDatabaseState,
} from '../core/db/moduleMigrator';
import { AddonHost, selectAddons, type AddonFactories } from './host';
import { IsolationBoundary, type AddonLogger } from './isolation';
import { AddonModeController } from './mode';
import { addonDatabaseState, recordAddonDatabaseState } from './state';
import { createArchiveAddon } from '../modules/archive';
import {
    createGuildSyncAddon,
    type GuildSyncDeps,
} from '../modules/guild-sync';
import { discordNoticeSender } from '../modules/guild-sync';
import { FluxerGuildWriter } from '../modules/guild-sync';
import {
    createHistoryAddon,
    editorThreads,
    historyLinkHook,
} from '../modules/history';
import type { HistoryPorts } from '../modules/history';
import { createIdentityAddon, type IdentityPorts } from '../modules/identity';
import { createNameSyncAddon } from '../modules/name-sync';
import { fidelityPorts } from '../wiring/fidelityPorts';
import { createRelayExtras, withRelayExtras } from '../modules/relay';
import type { RelayLookupPorts } from '../modules/relay';

export { requireAddonConfig } from '../core/config/modules';
export { addonDiscordIntents, addonDiscordPartials } from './intents';

/**
 * Prepares the add-on tables and records whether they are ready
 * (state.ts): after a failed migration the add-ons stay off and the relay
 * runs.
 */
export async function initAddonDatabase(
    config: AddonConfig,
    sequelize: Sequelize,
    logger: AddonLogger
): Promise<AddonDatabaseState> {
    const state = await migrateAddonDatabase(config, sequelize, logger);
    recordAddonDatabaseState(state);
    return state;
}

export interface AddonsHandle {
    degraded(): boolean;
    stopping(): boolean;
    stop(): Promise<void>;
}

/** What the add-ons need from BananaFederation. Built once in src/index.ts. */
export type AddonDeps = Omit<
    GuildSyncDeps,
    'historyEnabled' | 'identityEnabled' | 'bridge' | 'excludedChannels'
> & {
    readonly bridge: GuildSyncDeps['bridge'] &
        HistoryPorts &
        IdentityPorts &
        RelayLookupPorts;
};

/** Add-on implementations, each built only when it is switched on. */
export function addonFactories(
    deps: AddonDeps,
    config: AddonConfig
): AddonFactories {
    const sendNotice = discordNoticeSender(
        deps.discordClient,
        deps.isChannelLinked
    );
    return {
        guildSync: () => guildAddon(deps, config),
        history: () =>
            createHistoryAddon({
                discordClient: deps.discordClient,
                sequelize: deps.sequelize,
                listGuildLinks: deps.listGuildLinks,
                links: deps.bridge,
                ports: deps.bridge,
                writer: new FluxerGuildWriter(deps.fluxerClientRef),
                sendNotice,
                excludedChannels: config.excludedChannels,
                commandPrefix: deps.commandPrefix,
                inlineMax: config.historyInlineMax ?? 0,
                sendIntervalMs: config.historySendIntervalMs,
                statusSignal: deps.statusSignal,
            }),
        identity: () => identityAddon(deps, config, sendNotice),
        ...storageFactories(deps, config),
    };
}

// Live reactions and pins start and stop with guild-sync.
function guildAddon(deps: AddonDeps, config: AddonConfig) {
    return withRelayExtras(
        createGuildSyncAddon({
            ...deps,
            historyEnabled: config.history,
            identityEnabled: config.identity,
            excludedChannels: config.excludedChannels,
        }),
        createRelayExtras(
            {
                discordClient: deps.discordClient,
                fluxerClientRef: deps.fluxerClientRef,
                sequelize: deps.sequelize,
                lookups: deps.bridge,
                excludedChannels: config.excludedChannels,
            },
            (store, findPair, logger) =>
                fidelityPorts({
                    sequelize: deps.sequelize,
                    store,
                    listGuildLinks: deps.listGuildLinks,
                    links: deps.bridge,
                    findPair,
                    fluxerClientRef: deps.fluxerClientRef,
                    logger,
                })
        )
    );
}

function identityAddon(
    deps: AddonDeps,
    config: AddonConfig,
    sendNotice: ReturnType<typeof discordNoticeSender>
) {
    return createIdentityAddon({
        discordClient: deps.discordClient,
        fluxerClientRef: deps.fluxerClientRef,
        sequelize: deps.sequelize,
        listGuildLinks: deps.listGuildLinks,
        ports: deps.bridge,
        historyEnabled: config.history,
        links: deps.bridge,
        historyPorts: deps.bridge,
        editorThreads: editorThreads({
            listGuildLinks: deps.listGuildLinks,
            ports: deps.bridge,
            writer: new FluxerGuildWriter(deps.fluxerClientRef),
        }),
        sendNotice,
        commandPrefix: deps.commandPrefix,
        // A new link re-renders imported copies that mention them.
        onAccountLinked: config.history ? historyLinkHook(deps) : undefined,
    });
}

function storageFactories(deps: AddonDeps, config: AddonConfig) {
    const { archiveDir, fluxerDb } = config;
    return {
        ...(archiveDir
            ? {
                  archive: () =>
                      createArchiveAddon({
                          discordClient: deps.discordClient,
                          sequelize: deps.sequelize,
                          listGuildLinks: deps.listGuildLinks,
                          excludedChannels: config.excludedChannels,
                          dir: archiveDir,
                          reviewChannels: config.archiveReviewChannels,
                          minFreeBytes:
                              (config.archiveMinFreeGb ??
                                  DEFAULT_ARCHIVE_MIN_FREE_GB) *
                              1024 ** 3,
                      }),
              }
            : {}),
        ...(fluxerDb
            ? {
                  nameSync: () =>
                      createNameSyncAddon({
                          discordClient: deps.discordClient,
                          fluxerClientRef: deps.fluxerClientRef,
                          sequelize: deps.sequelize,
                          listGuildLinks: deps.listGuildLinks,
                          fluxerDb,
                      }),
              }
            : {}),
    };
}

/**
 * Starts the enabled add-ons. Returns null when add-ons are off, so the
 * caller leaves BananaFederation's behaviour untouched.
 */
export async function startAddons(
    config: AddonConfig,
    logger: AddonLogger,
    factories: AddonFactories
): Promise<AddonsHandle | null> {
    if (!config.enabled) {
        for (const warning of config.warnings)
            logger.warn(`[addons] ${warning}`);
        logger.info('[addons] Add-ons are disabled');
        return null;
    }
    // Settings that are only warnings while add-ons are on, such as a bad
    // BF_ADDONS_RESET_USER_ID, which leaves its one command off.
    for (const warning of config.warnings) logger.warn(`[addons] ${warning}`);
    if (addonDatabaseState() === 'failed') {
        logger.error(
            '[addons] Add-ons are off because their migrations failed. The relay keeps running.'
        );
        return null;
    }

    const mode = new AddonModeController(config.initialMode);
    const boundary = new IsolationBoundary(mode, logger);
    const { addons, missing } = selectAddons(config, factories);
    for (const key of missing) {
        logger.warn(`[addons] ${key} is enabled but not implemented yet`);
    }

    const host = new AddonHost(addons, {
        mode,
        boundary,
        logger,
        allowApply: config.allowApply,
    });
    const { started, failed } = await host.startAll();
    logger.info(
        `[addons] Mode ${mode.mode}, apply ${config.allowApply ? 'allowed' : 'not allowed'}. Started: ${started.join(', ') || 'none'}. Failed: ${failed.join(', ') || 'none'}.`
    );
    let stopping = false;
    return {
        degraded: () =>
            !!missing.length || !!failed.length || boundary.degraded(),
        stopping: () => stopping,
        stop: () => {
            stopping = true;
            return host.stopAll();
        },
    };
}

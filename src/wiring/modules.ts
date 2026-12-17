import {
    DEFAULT_ARCHIVE_MIN_FREE_GB,
    type ModulesConfig,
} from '../core/config/modules';
import type { ModuleFactories } from '../core/modules/host';
import { createArchiveModule } from '../modules/archive';
import {
    createGuildSyncModule,
    type GuildSyncDeps,
} from '../modules/guild-sync';
import { discordNoticeSender } from '../modules/guild-sync';
import { FluxerGuildWriter } from '../modules/guild-sync';
import {
    createHistoryModule,
    editorThreads,
    historyLinkHook,
} from '../modules/history';
import type { HistoryPorts } from '../modules/history';
import { createIdentityModule, type IdentityPorts } from '../modules/identity';
import { createNameSyncModule } from '../modules/name-sync';
import { fidelityPorts } from './fidelityPorts';
import { createRelayExtras, withRelayExtras } from '../modules/relay';
import type { RelayLookupPorts } from '../modules/relay';

/** What the add-ons need from BananaFederation. Built once in src/main.ts. */
export type ModuleDeps = Omit<
    GuildSyncDeps,
    'historyEnabled' | 'identityEnabled' | 'bridge' | 'excludedChannels'
> & {
    readonly bridge: GuildSyncDeps['bridge'] &
        HistoryPorts &
        IdentityPorts &
        RelayLookupPorts;
};

/** Add-on implementations, each built only when it is switched on. */
export function moduleFactories(
    deps: ModuleDeps,
    config: ModulesConfig
): ModuleFactories {
    const sendNotice = discordNoticeSender(
        deps.discordClient,
        deps.isChannelLinked
    );
    return {
        guildSync: () => guildAddon(deps, config),
        history: () =>
            createHistoryModule({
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
function guildAddon(deps: ModuleDeps, config: ModulesConfig) {
    return withRelayExtras(
        createGuildSyncModule({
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
    deps: ModuleDeps,
    config: ModulesConfig,
    sendNotice: ReturnType<typeof discordNoticeSender>
) {
    return createIdentityModule({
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

function storageFactories(deps: ModuleDeps, config: ModulesConfig) {
    const { archiveDir, fluxerDb } = config;
    return {
        ...(archiveDir
            ? {
                  archive: () =>
                      createArchiveModule({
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
                      createNameSyncModule({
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

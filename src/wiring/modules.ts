import type { Sequelize } from 'sequelize';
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
    PostgresHistoryStore,
    editorThreads,
    historyLinkHook,
} from '../modules/history';
import type { HistoryPorts } from '../modules/history';
import {
    createIdentityModule,
    PostgresIdentityStore,
    type IdentityPorts,
} from '../modules/identity';
import { createNameSyncModule } from '../modules/name-sync';
import { fidelityPorts } from './fidelityPorts';
import { createRelayExtras, withRelayExtras } from '../modules/relay';
import type { RelayLookupPorts } from '../modules/relay';

export type BridgePorts = Pick<GuildSyncDeps, 'links' | 'threadPorts'> & {
    readonly historyPorts: HistoryPorts;
    readonly identityPorts: IdentityPorts;
    readonly relayLookups: RelayLookupPorts;
};

/** What the add-ons need from BananaFederation. Built once in src/main.ts. */
export type ModuleDeps = Omit<
    GuildSyncDeps,
    | 'historyEnabled'
    | 'identityEnabled'
    | 'excludedChannels'
    | 'linkedMembers'
    | 'historyReady'
    | 'historyThreads'
    | 'historyTotals'
    | 'threadImporting'
    | 'isArchiveThread'
> &
    BridgePorts;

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
                links: deps.links,
                ports: deps.historyPorts,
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

/** Linked accounts, Discord user ID to Fluxer user ID. */
function linkedMembers(sequelize: Sequelize) {
    const store = new PostgresIdentityStore(sequelize);
    return async () =>
        new Map(
            (await store.listPairs()).map((pair) => [
                pair.discordUserId,
                pair.fluxerUserId,
            ])
        );
}

/** Text channels whose history is copied, or that gave up, may be bridged. */
function historyReady(store: PostgresHistoryStore) {
    // Completed imports only: a failed one waits for `history retry`
    // rather than being bridged with part of its history. Channels in
    // archive-thread mode are ready at once (history/store.ts).
    return (linkId: string) => store.channelsReadyToBridge(linkId);
}

/** Discord threads whose history import is not finished. */
function historyThreads(store: PostgresHistoryStore) {
    return (linkId: string) => store.threadsImporting(linkId);
}

function guildSyncDeps(deps: ModuleDeps, config: ModulesConfig): GuildSyncDeps {
    return {
        discordClient: deps.discordClient,
        fluxerClientRef: deps.fluxerClientRef,
        listGuildLinks: deps.listGuildLinks,
        isChannelLinked: deps.isChannelLinked,
        commandPrefix: deps.commandPrefix,
        sequelize: deps.sequelize,
        links: deps.links,
        threadPorts: deps.threadPorts,
        statusSignal: deps.statusSignal,
        threadReset: deps.threadReset,
        catchUp: deps.catchUp,
        linkedMembers: () => linkedMembers(deps.sequelize),
        historyReady: () =>
            historyReady(new PostgresHistoryStore(deps.sequelize)),
        historyThreads: () =>
            historyThreads(new PostgresHistoryStore(deps.sequelize)),
        historyTotals: () => {
            const history = new PostgresHistoryStore(deps.sequelize);
            return (id) => history.jobTotals(id);
        },
        threadImporting: (id) =>
            new PostgresHistoryStore(deps.sequelize).threadImporting(id),
        isArchiveThread: (id) =>
            new PostgresHistoryStore(deps.sequelize).isArchiveThread(id),
        historyEnabled: config.history,
        identityEnabled: config.identity,
        excludedChannels: config.excludedChannels,
    };
}

// Live reactions and pins start and stop with guild-sync.
function guildAddon(deps: ModuleDeps, config: ModulesConfig) {
    return withRelayExtras(
        createGuildSyncModule(guildSyncDeps(deps, config)),
        createRelayExtras(
            {
                discordClient: deps.discordClient,
                fluxerClientRef: deps.fluxerClientRef,
                sequelize: deps.sequelize,
                lookups: deps.relayLookups,
                excludedChannels: config.excludedChannels,
            },
            (store, findPair, logger) =>
                fidelityPorts({
                    sequelize: deps.sequelize,
                    store,
                    listGuildLinks: deps.listGuildLinks,
                    links: deps.links,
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
        ports: deps.identityPorts,
        historyEnabled: config.history,
        links: deps.links,
        historyPorts: deps.historyPorts,
        editorThreads: editorThreads({
            listGuildLinks: deps.listGuildLinks,
            ports: deps.historyPorts,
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

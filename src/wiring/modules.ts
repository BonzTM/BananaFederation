import type { Sequelize } from 'sequelize';
import {
    DEFAULT_ARCHIVE_MIN_FREE_GB,
    type ModulesConfig,
} from '../core/config/modules';
import type { ModuleRegistration } from '../core/modules/host';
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
import { createNameSyncModule, OwnershipStore } from '../modules/name-sync';
import { createAfkMoverModule } from '../modules/afk-mover';
import { fidelityPorts } from './fidelityPorts';
import { createRelayExtras, withRelayExtras } from '../modules/relay';
import type { FidelityRef, RelayLookupPorts } from '../modules/relay';
import type { RelayServices } from './relayPayloads';

export type BridgePorts = Pick<GuildSyncDeps, 'links' | 'threadPorts'> & {
    readonly historyPorts: HistoryPorts;
    readonly identityPorts: IdentityPorts;
    readonly fidelityRef: FidelityRef;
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
    BridgePorts &
    Pick<RelayServices, 'voiceTracker' | 'countAfkMove'>;

/** Add-on implementations, each built only when it is switched on. */
export function moduleRegistrations(
    deps: ModuleDeps,
    config: ModulesConfig
): readonly ModuleRegistration[] {
    const sendNotice = discordNoticeSender(
        deps.discordClient,
        deps.isChannelLinked
    );
    return [
        {
            key: 'guildSync',
            enabled: (c) => c.guildSync,
            create: () => guildAddon(deps, config),
        },
        {
            key: 'history',
            enabled: (c) => c.history,
            create: () => historyAddon(deps, config, sendNotice),
        },
        {
            key: 'identity',
            enabled: (c) => c.identity,
            create: () => identityAddon(deps, config, sendNotice),
        },
        {
            key: 'archive',
            enabled: (c) => !!c.archive,
            create: archiveFactory(deps, config),
        },
        {
            key: 'nameSync',
            enabled: (c) => !!c.nameSync,
            create: nameSyncFactory(deps, config),
        },
        {
            key: 'afkMover',
            enabled: (c) => !!c.afkMover,
            create: afkMoverFactory(deps, config),
        },
    ];
}

function historyAddon(
    deps: ModuleDeps,
    config: ModulesConfig,
    sendNotice: ReturnType<typeof discordNoticeSender>
) {
    return createHistoryModule({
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
    });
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
                fidelityRef: deps.fidelityRef,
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
        linkNotice: config.messageOwnership ? ownershipNotice : undefined,
        onAccountLinked: accountHook(deps, config),
    });
}

function archiveFactory(deps: ModuleDeps, config: ModulesConfig) {
    const { archiveDir } = config;
    if (!archiveDir) return undefined;
    return () =>
        createArchiveModule({
            discordClient: deps.discordClient,
            sequelize: deps.sequelize,
            listGuildLinks: deps.listGuildLinks,
            excludedChannels: config.excludedChannels,
            dir: archiveDir,
            reviewChannels: config.archiveReviewChannels,
            minFreeBytes:
                (config.archiveMinFreeGb ?? DEFAULT_ARCHIVE_MIN_FREE_GB) *
                1024 ** 3,
        });
}

function nameSyncFactory(deps: ModuleDeps, config: ModulesConfig) {
    const { fluxerDb } = config;
    if (!fluxerDb) return undefined;
    return () =>
        createNameSyncModule({
            discordClient: deps.discordClient,
            fluxerClientRef: deps.fluxerClientRef,
            sequelize: deps.sequelize,
            listGuildLinks: deps.listGuildLinks,
            messageOwnership: config.messageOwnership,
            fluxerDb,
        });
}

function afkMoverFactory(deps: ModuleDeps, config: ModulesConfig) {
    const { afk } = config;
    const { voiceTracker: tracker } = deps;
    if (!afk || !tracker) return undefined;
    return () =>
        createAfkMoverModule({
            fluxerClientRef: deps.fluxerClientRef,
            sequelize: deps.sequelize,
            listGuildLinks: deps.listGuildLinks,
            tracker,
            settings: afk,
            count: deps.countAfkMove,
        });
}

export const ownershipNotice =
    'If this server applies ownership transfers, your bridged messages on Fluxer become yours. You can edit or delete them. Fluxer edits stay on Fluxer and later Discord edits overwrite them. Fluxer’s “delete my messages” will remove them. Deleting a bridged copy on Fluxer can delete the Discord original where the relay mirrors deletes.';

function accountHook(deps: ModuleDeps, config: ModulesConfig) {
    const history = config.history ? historyLinkHook(deps) : undefined;
    if (!config.messageOwnership) return history;
    const store = new OwnershipStore(deps.sequelize);
    return async (pair: { discordUserId: string }) => {
        const outcomes = await Promise.allSettled([
            history?.(pair),
            storeForLinks(),
        ]);
        async function storeForLinks() {
            for (const link of (await deps.listGuildLinks()).slice(0, 50))
                await store.seed(link.id, pair.discordUserId);
        }
        if (outcomes.some((r) => r.status === 'rejected'))
            throw new Error('Account link maintenance failed');
    };
}

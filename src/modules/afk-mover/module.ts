import {
    ChannelType,
    Routes,
    type Client as FluxerClient,
} from '@fluxerjs/core';
import type { Sequelize } from 'sequelize';
import type { AfkConfig } from '../../core/config/modules';
import type { LinkedGuild } from '../../core/mapping/guildLink';
import {
    withTimeout,
    type FeatureModule,
    type ModuleContext,
} from '../../core/modules/host';
import { RepeatingTask } from '../../core/modules/loop';
import { isFluxerApiBlocked } from '../../core/platforms/fluxerApiGuard';
import { PostgresGuildSyncStore, resolveMode } from '../guild-sync';
import { AfkMover, type AfkPorts, type MoveOutcome } from './mover';
import type { VoiceMember } from './rule';
import type { VoiceTracker } from './tracker';

export const MODULE_NAME = 'afk-mover';
const BUSY_DELAY_MS = 5_000;
const IDLE_DELAY_MS = 15_000;
/** One Fluxer request. Short, so a stop fits the shared deadline. */
const REQUEST_TIMEOUT_MS = 5_000;

export interface AfkMoverModuleDeps {
    readonly fluxerClientRef: { readonly current: FluxerClient | null };
    readonly sequelize: Sequelize;
    readonly listGuildLinks: () => Promise<readonly LinkedGuild[]>;
    readonly tracker: VoiceTracker;
    readonly settings: AfkConfig;
    readonly count?: (outcome: MoveOutcome) => void;
}

function readyClient(deps: AfkMoverModuleDeps): FluxerClient {
    const client = deps.fluxerClientRef.current;
    if (!client?.isReady()) throw new Error('Fluxer gateway is not ready');
    return client;
}

const lookup = <T>(promise: Promise<T>) =>
    withTimeout(promise, REQUEST_TIMEOUT_MS, 'Fluxer lookup');

async function findTarget(deps: AfkMoverModuleDeps) {
    const client = deps.fluxerClientRef.current;
    if (!client?.isReady() || isFluxerApiBlocked()) return null;
    const channel = await lookup(
        client.channels.resolve(deps.settings.channelId)
    );
    const guildId = 'guildId' in channel ? channel.guildId : null;
    if (channel.type !== ChannelType.GuildVoice || typeof guildId !== 'string')
        throw new Error('BF_AFK_CHANNEL_ID is not a Fluxer voice channel');
    const guild = client.guilds.get(guildId);
    if (!guild) return null;
    return { guildId, builtInAfkChannelId: guild.afkChannelId };
}

/** The link's mode. The add-on's own dry run can only lower it. */
async function linkMode(
    deps: AfkMoverModuleDeps,
    context: ModuleContext,
    store: PostgresGuildSyncStore,
    guildId: string
) {
    const links = await deps.listGuildLinks();
    const link = links.find((l) => l.fluxerGuildId === guildId);
    if (!link)
        throw new Error('The AFK channel is in a community without a link');
    const { mode } = resolveMode(
        context.mode.mode,
        await store.loadSettings(link.id),
        context.allowApply
    );
    return mode === 'apply' && deps.settings.dryRun ? 'dry-run' : mode;
}

async function isMovable(
    client: FluxerClient,
    member: VoiceMember
): Promise<boolean> {
    for (const id of member.channelIds) {
        const channel = await lookup(client.channels.resolve(id));
        if (channel.type !== ChannelType.GuildVoice) return false;
    }
    const guild = client.guilds.get(member.guildId);
    if (!guild) return false;
    return !(await lookup(guild.members.resolve(member.userId))).user.bot;
}

export function afkPorts(
    deps: AfkMoverModuleDeps,
    context: ModuleContext,
    stopping: AbortSignal
): AfkPorts {
    const store = new PostgresGuildSyncStore(deps.sequelize);
    return {
        target: () => findTarget(deps),
        mode: (guildId) => linkMode(deps, context, store, guildId),
        movable: (member) => isMovable(readyClient(deps), member),
        move: async (guildId, userId) => {
            await readyClient(deps).rest.patch(
                Routes.guildMember(guildId, userId),
                {
                    body: { channel_id: deps.settings.channelId },
                    signal: AbortSignal.any([
                        stopping,
                        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                    ]),
                }
            );
        },
        count: (outcome) => deps.count?.(outcome),
    };
}

/**
 * AFK mover: moves idle members of one Fluxer community to a voice channel
 * of the operator's choice (docs/operations.md, AFK mover).
 */
export function createAfkMoverModule(deps: AfkMoverModuleDeps): FeatureModule {
    let running: { stop(): Promise<void> } | null = null;
    return {
        name: MODULE_NAME,
        async start(context) {
            const stopping = new AbortController();
            const mover = new AfkMover({
                settings: deps.settings,
                tracker: deps.tracker,
                ports: afkPorts(deps, context, stopping.signal),
                logger: context.logger,
                now: Date.now,
            });
            const task = new RepeatingTask(
                () => mover.pass(),
                BUSY_DELAY_MS,
                IDLE_DELAY_MS,
                () => context.logger.error('[afk-mover] Pass failed')
            );
            running = {
                stop: () => {
                    mover.stop();
                    stopping.abort();
                    return task.stop();
                },
            };
            task.start(IDLE_DELAY_MS);
            context.logger.info(
                `[afk-mover] Started. Timeout ${deps.settings.timeoutMs / 60_000} minutes, dry run ${deps.settings.dryRun ? 'on' : 'off'}.`
            );
        },
        async stop() {
            await running?.stop();
            running = null;
        },
    };
}

import {
    FluxerOwnershipWriter,
    ownershipCapability,
    OwnershipPaused,
} from '../fluxer-db';
import { OwnershipStore } from './ownershipStore';
import { ownershipPass, OwnershipLockLog } from './ownership';
import { Routes, type Client as FluxerClient } from '@fluxerjs/core';
import {
    Events,
    type Client as DiscordClient,
    type GuildMember,
    type PartialGuildMember,
    type PartialUser,
    type User,
} from 'discord.js';
import type { Sequelize } from 'sequelize';
import type { FeatureModule, ModuleContext } from '../../core/modules/host';
import type { ModuleLogger } from '../../core/modules/isolation';
import { RepeatingTask } from '../../core/modules/loop';
import { resolveMode } from '../guild-sync';
import type { LinkedGuild } from '../../core/mapping/guildLink';
import { isNotFound } from '../../core/platforms/notFound';
import { PostgresGuildSyncStore } from '../guild-sync';
import type { FluxerDbSettings } from '../../core/config/modules';
import { openFluxerDb, type FluxerDb } from '../fluxer-db';
import type { DiscordNames } from './names';
import { PostgresNameStore } from './store';
import { NameSync, describe, type NameSyncPorts } from './sync';
import { FluxerNameWriter, type CopyRef } from '../fluxer-db';

export const MODULE_NAME = 'name-sync';
const MAX_LINKS_PER_PASS = 50;
const BUSY_DELAY_MS = 2_000;
const IDLE_DELAY_MS = 60_000;
/** Authors are looked for again this often, to pick up new ones. */
const SEED_EVERY_MS = 60 * 60_000;
/** Lets the other add-ons start first. */
const FIRST_DELAY_MS = 120_000;
/** Sendable message flags (Fluxer packages/constants ChannelConstants.ts:132). */
const SENDABLE_FLAGS = (1 << 2) | (1 << 12) | (1 << 13);

export interface NameSyncAddonDeps {
    readonly discordClient: DiscordClient;
    readonly fluxerClientRef: { readonly current: FluxerClient | null };
    readonly sequelize: Sequelize;
    readonly listGuildLinks: () => Promise<readonly LinkedGuild[]>;
    readonly messageOwnership?: boolean;
    readonly fluxerDb: FluxerDbSettings;
}

/** The member's names now: as a member, else from their user profile. */
export async function discordNames(
    client: DiscordClient,
    guildId: string,
    userId: string
): Promise<DiscordNames | null> {
    try {
        const guild = await client.guilds.fetch(guildId);
        const member = await guild.members.fetch(userId);
        return {
            nick: member.nickname ?? null,
            globalName: member.user.globalName ?? null,
            username: member.user.username,
        };
    } catch (error) {
        if (!isNotFound(error)) throw error;
    }
    try {
        const user = await client.users.fetch(userId);
        return {
            nick: null,
            globalName: user.globalName ?? null,
            username: user.username,
        };
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}

function fluxerPorts(deps: NameSyncAddonDeps): NameSyncPorts {
    const fluxer = (): FluxerClient => {
        const client = deps.fluxerClientRef.current;
        if (!client?.isReady()) throw new Error('Fluxer gateway is not ready');
        return client;
    };
    return {
        names: (guildId, userId) =>
            discordNames(deps.discordClient, guildId, userId),
        refresh: async (copy: CopyRef) => {
            const routes = copyRoutes(copy);
            for (const [i, route] of routes.entries()) {
                try {
                    await flagsOnlyEdit(fluxer(), route);
                    return;
                } catch (error) {
                    if (!isNotFound(error) || i === routes.length - 1)
                        throw error;
                }
            }
        },
    };
}

/**
 * The webhook routes for one copy: as a channel message, then as a message
 * in a thread. A webhook edit in a thread needs `thread_id`, and the copy
 * table does not say which copies are in threads.
 */
export function copyRoutes(copy: CopyRef): string[] {
    if (!copy.webhookId || !copy.webhookToken) return [];
    const base = `${Routes.webhookExecute(copy.webhookId, copy.webhookToken)}/messages/${copy.messageId}`;
    return [base, `${base}?thread_id=${encodeURIComponent(copy.channelId)}`];
}

/** Re-sends a copy's own sendable flags, so Fluxer pushes a MESSAGE_UPDATE. */
async function flagsOnlyEdit(client: FluxerClient, route: string) {
    const current = (await client.rest.get(route, { auth: false })) as {
        flags?: unknown;
    };
    const flags = typeof current.flags === 'number' ? current.flags : 0;
    await client.rest.patch(route, {
        body: { flags: flags & SENDABLE_FLAGS },
        auth: false,
    });
}

/** Only ownership can preview. Name maintenance still requires apply. */
async function maintenanceLinks(
    deps: NameSyncAddonDeps,
    sync: PostgresGuildSyncStore,
    context: ModuleContext
): Promise<{ link: LinkedGuild; apply: boolean }[]> {
    const links = (await deps.listGuildLinks()).slice(0, MAX_LINKS_PER_PASS);
    const out = [];
    for (const link of links) {
        const settings = await sync.loadSettings(link.id);
        if (settings.direction !== 'discord-to-fluxer') continue;
        const { mode } = resolveMode(
            context.mode.mode,
            settings,
            context.allowApply
        );
        if (mode === 'apply' || (deps.messageOwnership && mode === 'dry-run'))
            out.push({ link, apply: mode === 'apply' });
    }
    return out;
}

function memberChanged(
    before: GuildMember | PartialGuildMember,
    after: GuildMember
): boolean {
    return before.partial || before.nickname !== after.nickname;
}

function userChanged(before: User | PartialUser, after: User): boolean {
    return (
        before.partial ||
        before.globalName !== after.globalName ||
        before.username !== after.username
    );
}

/**
 * Name sync: when a Discord member's name changes, every Fluxer copy of
 * their messages shows the new name (docs/design/history-rewrite.md).
 */
export function createNameSyncModule(deps: NameSyncAddonDeps): FeatureModule {
    let db: FluxerDb | null = null;
    let task: RepeatingTask | null = null;
    let detach: (() => void) | null = null;

    return {
        name: MODULE_NAME,
        async start(context: ModuleContext) {
            const logger: ModuleLogger = context.logger;
            const store = new PostgresNameStore(deps.sequelize);
            try {
                await store.retryFailed();
            } catch {
                throw new Error(
                    'Name sync could not initialize the bridge name store.'
                );
            }
            db = openFluxerDb(deps.fluxerDb, 'bananafederation-name-sync');
            const writer = new FluxerNameWriter(db);
            await writer.check(logger, false);
            task = nameTask(deps, context, store, db, writer);
            detach = listen(deps.discordClient, store, logger);
            task.start(FIRST_DELAY_MS);
        },
        async stop() {
            detach?.();
            detach = null;
            await task?.stop();
            task = null;
            await db?.close();
            db = null;
        },
    };
}

function nameTask(
    deps: NameSyncAddonDeps,
    context: ModuleContext,
    store: PostgresNameStore,
    db: FluxerDb,
    scope: FluxerNameWriter
): RepeatingTask {
    const sync = new PostgresGuildSyncStore(deps.sequelize);
    const run = linkPass(deps, context, store, sync, db);

    const own = deps.messageOwnership
        ? ownershipStep(deps, context, sync, db)
        : null;
    const seededAt = new Map<string, number>();
    return new RepeatingTask(
        async () => {
            if (!(await scope.check(context.logger, false))) return false;
            const enabled = own && (await own.ready());
            const links = await maintenanceLinks(deps, sync, context);
            const bot = deps.fluxerClientRef.current?.user?.id;
            let more = false;
            for (const { link, apply } of links) {
                if (
                    !(await scope.allows(
                        link.fluxerGuildId,
                        bot,
                        context.logger,
                        link.id
                    ))
                )
                    continue;
                if (
                    apply &&
                    Date.now() - (seededAt.get(link.id) ?? 0) > SEED_EVERY_MS
                ) {
                    await store.seed(link.discordGuildId, link.id);
                    seededAt.set(link.id, Date.now());
                }
                const maintenance = apply ? await run(link) : null;
                if (maintenance?.more) more = true;
                if (own && enabled?.messages)
                    more =
                        (await own.run(
                            link,
                            apply,
                            enabled.threads &&
                                (!apply || maintenance?.threadsReady === true)
                        )) || more;
            }
            return more;
        },
        BUSY_DELAY_MS,
        IDLE_DELAY_MS,
        () =>
            context.logger.error('[name-sync] Pass failed, retrying next cycle')
    );
}

function linkPass(
    deps: NameSyncAddonDeps,
    context: ModuleContext,
    store: PostgresNameStore,
    sync: PostgresGuildSyncStore,
    db: FluxerDb
) {
    const ports = fluxerPorts(deps);
    const logger = context.logger;
    return async (link: LinkedGuild) => {
        const guard = async () => {
            const settings = await sync.loadSettings(link.id);
            if (
                settings.direction !== 'discord-to-fluxer' ||
                resolveMode(context.mode.mode, settings, context.allowApply)
                    .mode !== 'apply'
            )
                throw new Error('Link writes stopped');
        };
        const writer = new FluxerNameWriter(db, guard);
        const names = new NameSync({
            store,
            writer,
            logger,
            now: () => new Date(),
            ports: {
                ...ports,
                refresh: async (copy) => {
                    await guard();
                    await ports.refresh(copy);
                },
            },
        });
        const more = await names.pass(link);
        const threadsReady = await giveThreads(
            writer,
            deps,
            logger,
            store,
            link
        );
        await keepBuckets(writer, store, logger, link.id);
        return { more, threadsReady };
    };
}

/** Gives webhook-owned threads to the bot; a failure waits for the next pass. */
async function giveThreads(
    writer: FluxerNameWriter,
    deps: NameSyncAddonDeps,
    logger: ModuleLogger,
    store: PostgresNameStore,
    link: LinkedGuild
): Promise<boolean> {
    const botId = deps.fluxerClientRef.current?.user?.id;
    if (!botId) return false;
    try {
        const changed = await writer.giveWebhookThreads(
            botId,
            link.fluxerGuildId,
            await store.threadScope(link.id)
        );
        if (changed > 0)
            logger.info(`[name-sync] ${changed} threads given to the bot`);
        return true;
    } catch (error) {
        logger.warn(`[name-sync] Thread owners not fixed: ${describe(error)}`);
        return false;
    }
}

/** Channels and threads checked per pass at most. */
const MAX_BUCKET_CHANNELS = 5_000;

/** Keeps Fluxer's search lower bounds set; a failure waits for the next pass. */
async function keepBuckets(
    writer: FluxerNameWriter,
    store: PostgresNameStore,
    logger: ModuleLogger,
    linkId: string
): Promise<void> {
    try {
        const changed = await writer.lowerBuckets(
            await store.oldestNative(linkId, MAX_BUCKET_CHANNELS)
        );
        if (changed > 0)
            logger.info(`[name-sync] ${changed} search lower bounds kept`);
    } catch (error) {
        logger.warn(
            `[name-sync] Search lower bounds not kept: ${describe(error)}`
        );
    }
}

/** Marks authors whose Discord names change. Returns the unsubscribe. */
function listen(
    client: DiscordClient,
    store: PostgresNameStore,
    logger: ModuleLogger
): () => void {
    const mark = (userId: string, guildId?: string) => {
        store.markDirty(userId, guildId).catch((error: unknown) => {
            logger.warn(
                `[name-sync] Could not mark ${userId}: ${describe(error)}`
            );
        });
    };
    const onMember = (
        before: GuildMember | PartialGuildMember,
        after: GuildMember
    ) => {
        if (memberChanged(before, after)) mark(after.id, after.guild.id);
    };
    const onUser = (before: User | PartialUser, after: User) => {
        if (userChanged(before, after)) mark(after.id);
    };
    client.on(Events.GuildMemberUpdate, onMember);
    client.on(Events.UserUpdate, onUser);
    return () => {
        client.off(Events.GuildMemberUpdate, onMember);
        client.off(Events.UserUpdate, onUser);
    };
}

function ownershipStep(
    deps: NameSyncAddonDeps,
    context: ModuleContext,
    sync: PostgresGuildSyncStore,
    db: FluxerDb
) {
    const store = new OwnershipStore(deps.sequelize);
    const locks = new OwnershipLockLog(Date.now);
    const run = async (link: LinkedGuild, apply: boolean, threads: boolean) => {
        const guard = async () => {
            const settings = await sync.loadSettings(link.id);
            if (
                settings.direction !== 'discord-to-fluxer' ||
                resolveMode(context.mode.mode, settings, context.allowApply)
                    .mode !== (apply ? 'apply' : 'dry-run')
            )
                throw new OwnershipPaused();
        };
        try {
            return await ownershipPass(
                store,
                new FluxerOwnershipWriter(db, guard),
                link,
                apply,
                context.logger,
                new Date(),
                locks,
                threads
            );
        } catch {
            context.logger.warn('[ownership] failed passes=1');
            return false;
        }
    };

    return { run, ready: ownershipGate(db, context.logger) };
}

function ownershipGate(db: FluxerDb, logger: ModuleLogger) {
    let warned: string | null = null;
    return async () => {
        const caps = await ownershipCapability(db).catch(() => ({
            messages: false,
            threads: false,
            problem: 'Capability check failed. Retrying next pass.',
        }));
        const { problem } = caps;
        if (problem && warned !== problem)
            logger.warn(
                `[ownership] Skipping ${caps.messages ? 'thread transfers' : 'transfers'}. ${problem}`
            );
        warned = problem;
        return caps;
    };
}

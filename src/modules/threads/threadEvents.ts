import {
    Events as FluxerEvents,
    ThreadChannel,
    type Client as FluxerClient,
} from '@fluxerjs/core';
import {
    Events,
    MessageType,
    type Client as DiscordClient,
    type Message,
    type PartialMessage,
} from 'discord.js';
import {
    isCommandMessage,
    DEFAULT_COMMAND_PREFIX,
} from '../../core/commands/commandPrefix';
import { isContentEdit, type EditView } from '../relay';
import type { ThreadMessageEvent, ThreadRelay } from './threadRelay';

/**
 * Feeds the thread relay from both gateways. Only messages inside threads
 * are passed on; the relay's own handlers deal with channel messages.
 *
 * A message that starts with the relay's command prefix is a command, and
 * the relay's channel relay never copies one; neither does the thread
 * relay (see src/core/commands/commandPrefix.ts).
 */

/** Message types a person writes. Joins, pins and renames are skipped. */
const DISCORD_USER_TYPES: ReadonlySet<MessageType> = new Set([
    MessageType.Default,
    MessageType.Reply,
]);
const FLUXER_DEFAULT_TYPE = 0;
const FLUXER_REPLY_TYPE = 19;

type Wrap = <A extends unknown[]>(
    task: string,
    fn: (...args: A) => Promise<void> | void
) => (...args: A) => void;

function discordEvent(
    message: Message | PartialMessage
): ThreadMessageEvent | null {
    const channel = message.channel;
    if (!channel.isThread()) return null;
    return {
        id: message.id,
        channelId: message.channelId,
        parentId: channel.parentId,
        webhookId: message.webhookId ?? null,
    };
}

/**
 * The relay event of a new Discord thread message the relay copies, or
 * null for one it skips: outside a thread, the bot's own, a join or pin
 * notice, or a command. Live messages and catch-up share these rules.
 */
export function discordThreadMessage(
    message: Message,
    botUserId: string | null | undefined,
    prefix: string
): ThreadMessageEvent | null {
    const event = discordEvent(message);
    if (!event || message.author.id === botUserId) return null;
    if (!DISCORD_USER_TYPES.has(message.type)) return null;
    if (isCommandMessage(message.content, prefix)) return null;
    return event;
}

/**
 * Listens on the Discord client and retries the relay's parked replies
 * meanwhile. Returns a function that stops both.
 */
export function listenToDiscordThreads(
    client: DiscordClient,
    relay: ThreadRelay,
    wrap: Wrap,
    prefix: string = DEFAULT_COMMAND_PREFIX
): () => void {
    const onCreate = wrap('thread-message', async (message: Message) => {
        const event = discordThreadMessage(message, client.user?.id, prefix);
        if (event) await relay.created('discord', event, message);
    });
    const onUpdate = wrap(
        'thread-edit',
        async (
            old: Message | PartialMessage,
            next: Message | PartialMessage
        ) => {
            const event = discordEvent(next);
            if (!event || next.partial) return;
            // A pin or link preview is not an edit (src/modules/relay/edits.ts).
            if (!isContentEdit(old, next, Date.now())) return;
            await relay.edited('discord', event, next);
        }
    );
    const onDelete = wrap(
        'thread-delete',
        async (message: Message | PartialMessage) => {
            const event = discordEvent(message);
            if (!event) return;
            await relay.deleted(
                'discord',
                event.id,
                event.parentId,
                event.channelId
            );
        }
    );
    client.on(Events.MessageCreate, onCreate);
    client.on(Events.MessageUpdate, onUpdate);
    client.on(Events.MessageDelete, onDelete);
    // Parked replies are retried while the relay listens.
    const flush = wrap('thread-flush', (pass: () => Promise<void>) => pass());
    relay.startFlushing(flush);
    return () => {
        relay.stopFlushing();
        client.off(Events.MessageCreate, onCreate);
        client.off(Events.MessageUpdate, onUpdate);
        client.off(Events.MessageDelete, onDelete);
    };
}

export interface FluxerMessageLike {
    readonly id: string;
    readonly channelId: string;
    readonly channel: unknown;
    readonly webhookId?: string | null;
    readonly type?: number;
    readonly partial?: boolean;
    readonly author?: { readonly id: string } | null;
    readonly content?: string | null;
    readonly editedAt?: Date | null;
}

function fluxerEvent(message: FluxerMessageLike): ThreadMessageEvent | null {
    const channel = message.channel;
    if (!(channel instanceof ThreadChannel)) return null;
    return {
        id: message.id,
        channelId: message.channelId,
        parentId: channel.parentId,
        webhookId: message.webhookId ?? null,
    };
}

/**
 * True for a Fluxer message the thread relay copies: not the bot's own,
 * written by a person (not a join or pin notice), and not a command.
 */
export function isFluxerUserMessage(
    message: Omit<FluxerMessageLike, 'channel' | 'channelId'>,
    botUserId: string | null | undefined,
    prefix: string
): boolean {
    if (message.author?.id === botUserId) return false;
    const type = Number(message.type ?? FLUXER_DEFAULT_TYPE);
    if (type !== FLUXER_DEFAULT_TYPE && type !== FLUXER_REPLY_TYPE)
        return false;
    return !isCommandMessage(message.content, prefix);
}

/** {@link discordThreadMessage}, for Fluxer. */
export function fluxerThreadMessage(
    message: FluxerMessageLike,
    botUserId: string | null | undefined,
    prefix: string
): ThreadMessageEvent | null {
    const event = fluxerEvent(message);
    if (!event || !isFluxerUserMessage(message, botUserId, prefix)) return null;
    return event;
}

/** Listens on one Fluxer client. Returns a function that stops it. */
export function listenToFluxerThreads(
    client: FluxerClient,
    relay: ThreadRelay,
    wrap: Wrap,
    prefix: string = DEFAULT_COMMAND_PREFIX
): () => void {
    const onCreate = wrap(
        'thread-message',
        async (message: FluxerMessageLike) => {
            const event = fluxerThreadMessage(message, client.user?.id, prefix);
            if (event) await relay.created('fluxer', event, message);
        }
    );
    const onUpdate = wrap(
        'thread-edit',
        async (old: EditView | null, next: FluxerMessageLike) => {
            const event = fluxerEvent(next);
            if (!event || next.partial) return;
            if (!isContentEdit(old, next, Date.now())) return;
            await relay.edited('fluxer', event, next);
        }
    );
    const onDelete = wrap(
        'thread-delete',
        async (message: FluxerMessageLike) => {
            const event = fluxerEvent(message);
            if (!event) return;
            await relay.deleted(
                'fluxer',
                event.id,
                event.parentId,
                event.channelId
            );
        }
    );
    client.on(FluxerEvents.MessageCreate, onCreate);
    client.on(FluxerEvents.MessageUpdate, onUpdate);
    client.on(FluxerEvents.MessageDelete, onDelete);
    return () => {
        client.off(FluxerEvents.MessageCreate, onCreate);
        client.off(FluxerEvents.MessageUpdate, onUpdate);
        client.off(FluxerEvents.MessageDelete, onDelete);
    };
}

/**
 * The Fluxer thread fields that thread settings sync compares
 * (src/modules/guild-sync/readers/fluxer.ts fluxerThread): only a change in one of them
 * schedules a cycle.
 */
const SETTING_KEYS = [
    'name',
    'archived',
    'locked',
    'appliedTags',
    'flags',
    'rateLimitPerUser',
    'autoArchiveDuration',
] as const;

/**
 * True when a Fluxer thread update changed a synced setting. The library
 * passes a shallow copy of the cached thread as the old one, or the new
 * thread itself when it had none cached (@fluxerjs/core CHANNEL_UPDATE
 * handler); without a copy to compare, the update counts.
 */
export function settingsChanged(old: unknown, next: object): boolean {
    if (old === next || typeof old !== 'object' || old === null) return true;
    const before = old as Record<string, unknown>;
    const after = next as Record<string, unknown>;
    return SETTING_KEYS.some(
        (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key])
    );
}

/**
 * Schedules a cycle when the settings of a synced Fluxer thread change,
 * as Discord's ThreadUpdate does (src/modules/guild-sync/module.ts SOURCE_EVENTS): the cycle
 * writes the edit back to Discord (src/modules/threads/threadSettings.ts). The library emits
 * ThreadUpdate for both CHANNEL_UPDATE and THREAD_UPDATE of a thread.
 * BananaFederation's own writes schedule a cycle too, which finds nothing to do.
 * Returns a function that stops it.
 */
export function listenToFluxerThreadSettings(
    client: FluxerClient,
    isSynced: (fluxerThreadId: string) => Promise<boolean>,
    notify: () => void,
    wrap: Wrap
): () => void {
    const onUpdate = wrap(
        'thread-settings',
        async (old: unknown, next: unknown) => {
            if (!(next instanceof ThreadChannel)) return;
            if (!settingsChanged(old, next)) return;
            if (!(await isSynced(next.id))) return;
            notify();
        }
    );
    client.on(FluxerEvents.ThreadUpdate, onUpdate);
    return () => {
        client.off(FluxerEvents.ThreadUpdate, onUpdate);
    };
}

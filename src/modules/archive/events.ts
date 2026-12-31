import {
    Events,
    type Client as DiscordClient,
    type Message,
    type PartialMessage,
    type ReadonlyCollection,
} from 'discord.js';
import type { KeyedQueue } from '../../core/util/keyedQueue';
import type { ArchiveUpkeep } from './upkeep';

type Wrap = <A extends unknown[]>(
    task: string,
    fn: (...args: A) => Promise<void> | void
) => (...args: A) => void;

type AnyMessage = Message | PartialMessage;

// A previously archived channel can later be excluded. Deletions must still
// be honored, but an edit may not repopulate content from the excluded scope.
export function inArchiveScope(
    message: AnyMessage,
    excluded: ReadonlySet<string>
) {
    if (!excluded.size) return true;
    if (excluded.has(message.channelId)) return false;
    const channel = message.channel;
    if (!channel || !('parentId' in channel)) return false;
    if (channel.parentId && excluded.has(channel.parentId)) return false;
    if (!channel.isThread()) return true;
    const parent = channel.parent;
    return !!parent && (!parent.parentId || !excluded.has(parent.parentId));
}

/**
 * Keeps archived messages in step with Discord: an edit is stored again,
 * a delete removes the message and files only it used. New messages come
 * in through liveArchive.ts and the regular pass. Returns a function that
 * stops listening.
 */
export function listenToArchiveEdits(
    client: DiscordClient,
    upkeep: Pick<ArchiveUpkeep, 'edited' | 'deleted'>,
    queue: KeyedQueue,
    excluded: ReadonlySet<string>,
    wrap: Wrap
): () => void {
    const onUpdate = wrap(
        'archive-edit',
        async (_old: AnyMessage, next: AnyMessage) => {
            const guildId = next.guildId;
            if (!guildId || !inArchiveScope(next, excluded)) return;
            await queue.run(next.channelId, () =>
                upkeep.edited(guildId, next.channelId, next.id)
            );
        }
    );
    const onDelete = wrap('archive-delete', async (message: AnyMessage) => {
        if (message.guildId)
            await queue.run(message.channelId, () =>
                upkeep.deleted(message.id)
            );
    });
    const onBulkDelete = wrap(
        'archive-delete',
        async (messages: ReadonlyCollection<string, AnyMessage>) => {
            // Discord deletes at most 100 messages in one bulk delete.
            if (messages.size > 100)
                throw new Error('Invalid archive delete batch');
            const channelId = messages.first()?.channelId;
            if (!channelId) return;
            await queue.run(channelId, async () => {
                for (const id of messages.keys()) await upkeep.deleted(id);
            });
        }
    );
    client.on(Events.MessageUpdate, onUpdate);
    client.on(Events.MessageDelete, onDelete);
    client.on(Events.MessageBulkDelete, onBulkDelete);
    return () => {
        client.off(Events.MessageUpdate, onUpdate);
        client.off(Events.MessageDelete, onDelete);
        client.off(Events.MessageBulkDelete, onBulkDelete);
    };
}

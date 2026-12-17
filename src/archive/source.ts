import { Routes, type Client as DiscordClient } from 'discord.js';
import { isUnknownMessage } from '../guild-sync/notifier';
import { isNotFound } from '../core/platforms/notFound';
import type { ArchiveSource } from './types';

/**
 * Discord's REST API through discord.js's client. Its REST manager keeps
 * to Discord's rate limits: it queues requests per route bucket, waits out
 * a 429's retry-after, and retries server errors. Responses are the raw
 * API objects, which the archive stores as they are.
 */
export function discordArchiveSource(client: DiscordClient): ArchiveSource {
    return {
        async page(channelId, afterId, limit, signal) {
            const query = new URLSearchParams({
                after: afterId,
                limit: String(limit),
            });
            const result = await client.rest.get(
                Routes.channelMessages(channelId),
                { query, signal }
            );
            if (!Array.isArray(result))
                throw new Error('Invalid Discord archive page');
            return result;
        },
        async message(channelId, messageId, signal) {
            try {
                const raw = await client.rest.get(
                    Routes.channelMessage(channelId, messageId),
                    { signal }
                );
                if (raw == null) throw new Error('Invalid Discord message');
                return raw;
            } catch (error) {
                // Unknown Channel, permission failures and a generic 404
                // cannot prove deletion of an individual message.
                if (
                    isUnknownMessage(error) &&
                    (error as { status?: number }).status === 404
                )
                    return null;
                throw error;
            }
        },
        member: (guildId, userId) =>
            orNull(() => client.rest.get(Routes.guildMember(guildId, userId))),
    };
}

/** The result, or null when Discord says it does not exist. */
async function orNull(get: () => Promise<unknown>): Promise<unknown | null> {
    try {
        return await get();
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}

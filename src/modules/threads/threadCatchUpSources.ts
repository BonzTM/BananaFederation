import {
    Message as FluxerMessage,
    Routes,
    type Client as FluxerClient,
} from '@fluxerjs/core';
import type { Client as DiscordClient, Message } from 'discord.js';
import {
    isFluxerApiBlockError,
    isFluxerApiBlocked,
    markFluxerApiBlocked,
} from '../../core/platforms/fluxerApiGuard';
import type { LinkedGuild } from '../../core/mapping/guildLink';
import type {
    CatchUpThread,
    FoundMessage,
    ThreadPage,
    ThreadCatchUpSource,
} from './threadCatchUp';
import { discordThreadMessage, isFluxerUserMessage } from './threadEvents';

/**
 * Where thread catch-up reads each platform. Messages pass the same skip
 * rules as live ones (src/modules/threads/threadEvents.ts).
 */

/** Bound on the guild links one run reads. */
export const MAX_CATCH_UP_GUILDS = 50;

type ListGuilds = () => Promise<readonly LinkedGuild[]>;

async function linkedGuilds(list: ListGuilds) {
    const links = await list();
    if (links.length > MAX_CATCH_UP_GUILDS)
        throw new Error('Thread guild limit exceeded');
    return links;
}

async function discordActive(
    client: DiscordClient,
    list: ListGuilds,
    limit: number
): Promise<CatchUpThread[]> {
    const out: CatchUpThread[] = [];
    for (const link of await linkedGuilds(list)) {
        const guild = await client.guilds.fetch(link.discordGuildId);
        const active = await guild.channels.fetchActiveThreads(false);
        for (const thread of active.threads.values()) {
            if (out.length >= limit) return out;
            if (!thread.parentId) continue;
            out.push({
                id: thread.id,
                parentId: thread.parentId,
                guildId: guild.id,
                lastMessageId: thread.lastMessageId ?? null,
            });
        }
    }
    return out;
}

async function discordAfter(
    client: DiscordClient,
    thread: CatchUpThread,
    afterId: string,
    limit: number,
    prefix: string
): Promise<ThreadPage> {
    const channel = await client.channels.fetch(thread.id);
    if (
        !client.user ||
        !channel?.isThread() ||
        channel.guildId !== thread.guildId ||
        channel.parentId !== thread.parentId
    )
        throw new Error('Discord thread unavailable');
    const page = await channel.messages.fetch({
        after: afterId,
        limit,
        cache: false,
    });
    if (page.size > limit) throw new Error('Oversized Discord thread page');
    const found: FoundMessage[] = [];
    for (const message of page.values()) {
        if (
            message.channelId !== thread.id ||
            message.guildId !== thread.guildId
        )
            throw new Error('Unexpected Discord thread message scope');
        const event = discordThreadMessage(
            message as Message,
            client.user?.id,
            prefix
        );
        if (event) found.push({ event, raw: message });
    }
    return { ids: [...page.keys()], found };
}

export function discordThreadSource(
    client: DiscordClient,
    list: ListGuilds,
    prefix: string
): ThreadCatchUpSource {
    return {
        side: 'discord',
        activeThreads: (limit) => discordActive(client, list, limit),
        messagesAfter: (thread, afterId, limit) =>
            discordAfter(client, thread, afterId, limit, prefix),
    };
}

/** Throws while the Fluxer API blocks this IP; starts the cooldown on one. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
    if (isFluxerApiBlocked()) throw new Error('Fluxer API blocked this IP');
    try {
        return await work();
    } catch (error) {
        if (isFluxerApiBlockError(error)) markFluxerApiBlocked();
        throw error;
    }
}

async function fluxerActive(
    client: FluxerClient,
    list: ListGuilds,
    limit: number
): Promise<CatchUpThread[]> {
    const out: CatchUpThread[] = [];
    for (const link of await linkedGuilds(list)) {
        const guild = await client.guilds.fetch(link.fluxerGuildId);
        const active = await guild.fetchActiveThreads();
        for (const thread of active.threads) {
            if (out.length >= limit) return out;
            if (!thread.parentId) continue;
            out.push({
                id: thread.id,
                parentId: thread.parentId,
                guildId: guild.id,
                lastMessageId: thread.lastMessageId ?? null,
            });
        }
    }
    return out;
}

type RawFluxerMessage = ConstructorParameters<typeof FluxerMessage>[1];

async function fluxerAfter(
    client: FluxerClient,
    thread: CatchUpThread,
    afterId: string,
    limit: number,
    prefix: string
): Promise<ThreadPage> {
    const query = new URLSearchParams({ after: afterId, limit: `${limit}` });
    const rows = await client.rest.get<RawFluxerMessage[]>(
        `${Routes.channelMessages(thread.id)}?${query.toString()}`
    );
    if (!client.user || !Array.isArray(rows) || rows.length > limit) {
        throw new Error(`Fluxer returned no message list for ${thread.id}`);
    }
    const found: FoundMessage[] = [];
    for (const row of rows) {
        if (
            row.channel_id !== thread.id ||
            (row.guild_id && row.guild_id !== thread.guildId)
        )
            throw new Error('Unexpected thread message scope');
        const message = new FluxerMessage(client, {
            ...row,
            guild_id: row.guild_id ?? thread.guildId,
        });
        if (!isFluxerUserMessage(message, client.user?.id, prefix)) continue;
        found.push({
            event: {
                id: message.id,
                channelId: thread.id,
                parentId: thread.parentId,
                webhookId: message.webhookId ?? null,
            },
            raw: message,
        });
    }
    return { ids: rows.map((row) => row.id), found };
}

export function fluxerThreadSource(
    clientRef: { readonly current: FluxerClient | null },
    list: ListGuilds,
    prefix: string
): ThreadCatchUpSource {
    const client = (): FluxerClient => {
        if (!clientRef.current) throw new Error('Fluxer client is not up');
        return clientRef.current;
    };
    return {
        side: 'fluxer',
        activeThreads: (limit) =>
            guarded(() => fluxerActive(client(), list, limit)),
        messagesAfter: (thread, afterId, limit) =>
            guarded(() =>
                fluxerAfter(client(), thread, afterId, limit, prefix)
            ),
    };
}

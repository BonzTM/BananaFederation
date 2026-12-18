import {
    ForumChannel as FluxerForumChannel,
    MediaChannel as FluxerMediaChannel,
    Routes,
    ThreadChannel as FluxerThreadChannel,
    type Message as FluxerMessage,
} from '@fluxerjs/core';
import {
    ChannelFlags,
    ChannelType,
    PermissionFlagsBits,
    type AnyThreadChannel,
    type GuildTextThreadCreateOptions,
    type NewsChannel,
    type TextChannel,
    type ThreadAutoArchiveDuration,
    type ThreadEditOptions,
} from 'discord.js';
import { dateNote, optOutPayload } from '../modules/history';
import type { SnapshotSide } from '../core/db/schema';
import type {
    LinkedChannel,
    RelayPayload,
    ThreadSource,
} from '../modules/relay';
import { isNotFound } from '../core/platforms/notFound';
import { discordThread } from '../modules/guild-sync';
import { fluxerThread as snapFluxerThread } from '../modules/guild-sync';
import {
    type DiscordThreadInfo,
    type FluxerThreadInfo,
    type ThreadMirrorPorts,
    type ThreadRelayPorts,
    discordPostWebhook,
    discordThreadWebhook,
    fluxerThreadWebhook,
} from '../modules/threads';
import {
    type RelayPayloads,
    type DiscordMessage,
    BACKFILL_AGE_MS,
} from './relayPayloads';

export class RelayThreadPorts
    implements ThreadSource, ThreadRelayPorts, ThreadMirrorPorts
{
    constructor(private readonly shared: RelayPayloads) {}
    private readonly up = this.shared.up;
    private readonly fluxer = this.shared.fluxer.bind(this.shared);
    private readonly quiet = this.shared.quiet.bind(this.shared);
    private readonly toFluxerPayload = this.shared.toFluxerPayload.bind(
        this.shared
    );
    private readonly toDiscordPayload = this.shared.toDiscordPayload.bind(
        this.shared
    );
    private readonly starterPayload = this.shared.starterPayload.bind(
        this.shared
    );
    private readonly isOptedOut = this.shared.isOptedOut.bind(this.shared);

    // ---- ThreadSource

    async starter(guildId: string, threadId: string): Promise<RelayPayload> {
        const { discordClient } = this.up;
        const thread = await discordClient.channels.fetch(threadId);
        if (!thread?.isThread()) throw new Error(`${threadId} is not a thread`);
        const message = await thread.fetchStarterMessage().catch(() => null);
        if (!message) {
            return {
                content:
                    '*The first message of this post is no longer available.*',
                username: discordClient.user?.username ?? 'BananaFederation',
                avatarURL: discordClient.user?.avatarURL() ?? '',
            };
        }
        const payload = (await this.isOptedOut(message.author.id))
            ? optOutPayload()
            : await this.starterPayload(guildId, message as DiscordMessage);
        if (Date.now() - message.createdTimestamp < BACKFILL_AGE_MS)
            return payload;
        // Fluxer dates a message at the moment it is posted, so an older
        // post carries its original time in the text.
        const note = dateNote(message.createdAt);
        return {
            ...payload,
            content: payload.content ? `${payload.content}\n${note}` : note,
        };
    }

    /**
     * The members of a private Discord thread. The bot joins it first:
     * Discord sends a private thread's messages only to its members, and
     * the thread relay needs them.
     */
    async members(_guildId: string, threadId: string): Promise<string[]> {
        const thread = await this.up.discordClient.channels.fetch(threadId);
        if (!thread?.isThread()) throw new Error(`${threadId} is not a thread`);
        if (!thread.joined && thread.joinable) await thread.join();
        const members = await thread.members.fetch();
        return [...members.keys()];
    }

    // ---- ThreadRelayPorts

    private async discordWebhook(link: LinkedChannel, threadId: string) {
        const client = await this.up.webhookService.getDiscordWebhook(
            link.discordWebhook.id,
            link.discordWebhook.token
        );
        if (!client) throw new Error('the Discord webhook is gone');
        return { client, scoped: discordThreadWebhook(client, threadId) };
    }

    /** Who may be pinged travels in the payload (toFluxerPayload). */
    private fluxerWebhook(link: LinkedChannel, threadId: string) {
        return fluxerThreadWebhook(this.fluxer(), link.fluxerWebhook, {
            threadId,
        });
    }

    async send(
        to: SnapshotSide,
        link: LinkedChannel,
        threadId: string,
        raw: unknown
    ): Promise<string> {
        const { webhookService } = this.up;
        if (to === 'fluxer') {
            const payload = await this.toFluxerPayload(
                raw as DiscordMessage,
                link.guildLinkId
            );
            const sent = await webhookService.sendCopyViaFluxerWebhook(
                this.fluxerWebhook(link, threadId),
                payload
            );
            if (!sent.ok) throw sent.error;
            return sent.messageId;
        }
        const payload = await this.toDiscordPayload(
            raw as FluxerMessage,
            link.guildLinkId
        );
        const { scoped } = await this.discordWebhook(link, threadId);
        const sent = await webhookService.sendMessageViaDiscordWebhook(
            scoped,
            payload
        );
        return sent.messageId;
    }

    async edit(
        to: SnapshotSide,
        link: LinkedChannel,
        threadId: string,
        messageId: string,
        raw: unknown
    ): Promise<void> {
        const { webhookService } = this.up;
        if (to === 'fluxer') {
            const payload = await this.toFluxerPayload(
                raw as DiscordMessage,
                link.guildLinkId
            );
            await webhookService.editMessageViaFluxerWebhook(
                this.fluxerWebhook(link, threadId),
                messageId,
                payload
            );
            return;
        }
        const payload = await this.toDiscordPayload(
            raw as FluxerMessage,
            link.guildLinkId
        );
        const { scoped } = await this.discordWebhook(link, threadId);
        await webhookService.editMessageViaDiscordWebhook(
            scoped,
            messageId,
            payload
        );
    }

    async remove(
        to: SnapshotSide,
        link: LinkedChannel,
        threadId: string,
        messageId: string
    ): Promise<void> {
        if (to === 'discord') {
            const { client } = await this.discordWebhook(link, threadId);
            await client.deleteMessage(messageId, threadId);
            return;
        }
        const { id, token } = link.fluxerWebhook;
        const route = `${Routes.webhookExecute(id, token)}/messages/${messageId}?thread_id=${encodeURIComponent(threadId)}`;
        await this.fluxer().rest.delete(route, { auth: false });
    }

    /** A thread message as `raw`, or null when it or its thread is gone. */
    async fetch(
        side: SnapshotSide,
        threadId: string,
        messageId: string
    ): Promise<unknown | null> {
        try {
            if (side === 'fluxer') {
                return await this.fluxer().channels.fetchMessage(
                    threadId,
                    messageId
                );
            }
            const thread = await this.up.discordClient.channels.fetch(threadId);
            if (!thread?.isThread()) return null;
            return await thread.messages.fetch({ message: messageId });
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    // ---- ThreadMirrorPorts

    fluxerBotId(): string | null {
        return this.up.fluxerClientRef.current?.user?.id ?? null;
    }

    discordBotId(): string | null {
        return this.up.discordClient.user?.id ?? null;
    }

    /**
     * The thread as the Fluxer reader snapshots it, so its private flag
     * (type 12), slowmode and auto-archive match what the sync compares.
     */
    async fluxerThread(threadId: string): Promise<FluxerThreadInfo | null> {
        const client = this.fluxer();
        const thread = await client.channels.fetch(threadId);
        if (!(thread instanceof FluxerThreadChannel) || !thread.parentId) {
            return null;
        }
        const parent = await client.channels.fetch(thread.parentId);
        // Media channels hold posts like forums do.
        const forum =
            parent instanceof FluxerForumChannel ||
            parent instanceof FluxerMediaChannel;
        const tagNames = new Map(
            forum ? parent.availableTags.map((t) => [t.id, t.name]) : []
        );
        return {
            ...snapFluxerThread(thread, tagNames),
            parentId: thread.parentId,
            ownerId: thread.ownerId,
            forum,
        };
    }

    /** Fluxer lists thread members 100 at a time (ThreadRequestSchemas.ts). */
    private static readonly MEMBER_PAGE = 100;
    private static readonly MAX_MEMBER_PAGES = 10;

    async fluxerThreadMembers(threadId: string): Promise<string[]> {
        const thread = await this.fluxer().channels.fetch(threadId);
        if (!(thread instanceof FluxerThreadChannel)) {
            throw new Error(`${threadId} is not a Fluxer thread`);
        }
        const ids: string[] = [];
        let after: string | undefined;
        for (let page = 0; page < RelayThreadPorts.MAX_MEMBER_PAGES; page++) {
            const members = await thread.members.fetch({
                after,
                limit: RelayThreadPorts.MEMBER_PAGE,
            });
            for (const m of members) if (m.userId) ids.push(m.userId);
            if (members.length < RelayThreadPorts.MEMBER_PAGE) break;
            after = members[members.length - 1].userId ?? undefined;
            if (!after) break;
        }
        return ids;
    }

    /** Upper bound on members added to one private Discord thread. */
    private static readonly MAX_ADDED_MEMBERS = 100;

    async addDiscordThreadMembers(
        threadId: string,
        userIds: readonly string[]
    ): Promise<void> {
        const thread = await this.up.discordClient.channels.fetch(threadId);
        if (!thread?.isThread()) throw new Error(`${threadId} is not a thread`);
        const failed: string[] = [];
        for (const id of userIds.slice(0, RelayThreadPorts.MAX_ADDED_MEMBERS)) {
            // A linked account that left the server cannot be added.
            await thread.members.add(id).catch(() => failed.push(id));
        }
        if (failed.length > 0) {
            throw new Error(`could not add ${failed.join(', ')}`);
        }
    }

    /** A Discord thread as the mirror sees it, read as the reader does. */
    private discordThreadInfo(
        thread: AnyThreadChannel,
        parent: object
    ): DiscordThreadInfo {
        const tags = 'availableTags' in parent ? parent.availableTags : [];
        const tagNames = new Map(
            (tags as readonly { id: string; name: string }[]).map((t) => [
                t.id,
                t.name,
            ])
        );
        // The mirror reads the look's settings, never its IDs.
        const look = discordThread(thread, tagNames);
        return { id: thread.id, ownerId: thread.ownerId, look };
    }

    async activeDiscordThreads(
        link: LinkedChannel
    ): Promise<DiscordThreadInfo[]> {
        const parent = await this.up.discordClient.channels.fetch(
            link.discordChannelId
        );
        if (!parent || !('threads' in parent) || parent.isThread()) return [];
        const active = await parent.threads.fetchActive(false);
        return [...active.threads.values()].map((t) =>
            this.discordThreadInfo(t, parent)
        );
    }

    /** The Fluxer thread's lock, slowmode and auto-archive, where they differ. */
    private static settingChanges(
        thread: AnyThreadChannel,
        info: FluxerThreadInfo
    ): ThreadEditOptions {
        return {
            ...(info.locked && !thread.locked ? { locked: true } : {}),
            ...(info.rateLimitPerUser !== undefined &&
            info.rateLimitPerUser !== (thread.rateLimitPerUser ?? 0)
                ? { rateLimitPerUser: info.rateLimitPerUser }
                : {}),
            ...(info.autoArchiveDuration !== undefined &&
            info.autoArchiveDuration !== thread.autoArchiveDuration
                ? {
                      autoArchiveDuration:
                          info.autoArchiveDuration as ThreadAutoArchiveDuration,
                  }
                : {}),
        };
    }

    /** The Fluxer thread's pin, where it differs. */
    private static flagChanges(
        thread: AnyThreadChannel,
        info: FluxerThreadInfo
    ): ThreadEditOptions {
        const pin =
            info.pinned === true && !thread.flags.has(ChannelFlags.Pinned);
        return pin ? { flags: ChannelFlags.Pinned } : {};
    }

    /**
     * One edit of a new thread. When Discord refuses it, the thread keeps
     * what it had, and the refusal is noted for the mirror to log.
     */
    private static async tryEdit(
        thread: AnyThreadChannel,
        changes: ThreadEditOptions,
        refused: string[]
    ): Promise<AnyThreadChannel> {
        const fields = Object.keys(changes);
        if (fields.length === 0) return thread;
        try {
            return await thread.edit(changes);
        } catch (error) {
            const detail =
                error instanceof Error ? error.message : String(error);
            refused.push(`${fields.join(', ')} (${detail})`);
            return thread;
        }
    }

    /**
     * Gives a new Discord thread the Fluxer thread's lock, slowmode,
     * auto-archive and pin, where they differ. The pin is its own edit:
     * Discord refuses it when the forum has a pinned post already, and
     * that must not cost the other settings. Needs Manage Threads; what
     * Discord refuses keeps Discord's default, which the sync never writes
     * to Fluxer: the next cycle tries to write the Fluxer value back to
     * Discord instead (threadSettings.ts). The thread returned is
     * the one the last edit that took gave back, so its look is the copy's.
     */
    private async matchSettings(
        thread: AnyThreadChannel,
        info: FluxerThreadInfo
    ): Promise<{ thread: AnyThreadChannel; refused: string[] }> {
        const refused: string[] = [];
        const set = await RelayThreadPorts.tryEdit(
            thread,
            RelayThreadPorts.settingChanges(thread, info),
            refused
        );
        const flagged = await RelayThreadPorts.tryEdit(
            set,
            RelayThreadPorts.flagChanges(set, info),
            refused
        );
        return { thread: flagged, refused };
    }

    /** A new copy as the mirror sees it, with the settings Discord refused. */
    private async matchedInfo(
        thread: AnyThreadChannel,
        info: FluxerThreadInfo,
        parent: object
    ): Promise<DiscordThreadInfo> {
        const matched = await this.matchSettings(thread, info);
        const copy = this.discordThreadInfo(matched.thread, parent);
        return matched.refused.length === 0
            ? copy
            : { ...copy, refused: matched.refused };
    }

    /** The Fluxer post's first message, or a placeholder when it is gone. */
    private async fluxerStarter(
        info: FluxerThreadInfo,
        guildLinkId: string
    ): Promise<RelayPayload> {
        const message = await this.fluxer()
            .channels.fetchMessage(info.id, info.id)
            .catch(() => null);
        if (message) {
            return this.quiet(
                await this.toDiscordPayload(message, guildLinkId)
            );
        }
        const me = this.up.discordClient.user;
        return {
            content: '*The first message of this post is no longer available.*',
            username: me?.username ?? 'BananaFederation',
            avatarURL: me?.avatarURL() ?? '',
        };
    }

    async createDiscordPost(
        link: LinkedChannel,
        info: FluxerThreadInfo,
        starter: unknown | null
    ): Promise<DiscordThreadInfo> {
        const forum = await this.up.discordClient.channels.fetch(
            link.discordChannelId
        );
        if (
            forum?.type !== ChannelType.GuildForum &&
            forum?.type !== ChannelType.GuildMedia
        ) {
            throw new Error(`${link.discordChannelId} is not a forum`);
        }
        const appliedTags = info.tags.flatMap((name) => {
            const tag = forum.availableTags.find((t) => t.name === name);
            return tag ? [tag.id] : [];
        });
        // A post's first message pings no one, like a Discord starter.
        const payload = starter
            ? this.quiet(
                  await this.toDiscordPayload(
                      starter as FluxerMessage,
                      link.guildLinkId
                  )
              )
            : await this.fluxerStarter(info, link.guildLinkId);
        const { client } = await this.discordWebhook(link, '');
        const post = discordPostWebhook(client, {
            threadName: info.name,
            appliedTags,
        });
        await this.up.webhookService.sendMessageViaDiscordWebhook(
            post.client,
            payload
        );
        const threadId = post.threadId();
        if (!threadId) throw new Error('Discord did not name the new post');
        return this.newPost(threadId, info, forum);
    }

    /**
     * A post the webhook just started, given the Fluxer post's settings. If
     * this fails, the next attempt adopts the post (threadMirror.ts).
     */
    private async newPost(
        threadId: string,
        info: FluxerThreadInfo,
        forum: object
    ): Promise<DiscordThreadInfo> {
        const thread = await this.up.discordClient.channels.fetch(threadId, {
            force: true,
        });
        if (!thread?.isThread()) {
            throw new Error(`Discord post ${threadId} is not a thread`);
        }
        return this.matchedInfo(thread, info, forum);
    }

    /** True when the bot may start a private thread in the channel. */
    private canStartPrivate(parent: TextChannel): boolean {
        const me = this.up.discordClient.user;
        const perms = me ? parent.permissionsFor(me) : null;
        return (
            perms?.has([
                PermissionFlagsBits.CreatePrivateThreads,
                PermissionFlagsBits.SendMessagesInThreads,
            ]) === true
        );
    }

    /**
     * Starts a thread with the Fluxer thread's slowmode and auto-archive.
     * A private Fluxer thread gets a private thread, which only a text
     * channel holds; when the bot may not start one there, it returns
     * null and starts nothing. A private thread is never made public.
     */
    async createDiscordThread(
        link: LinkedChannel,
        info: FluxerThreadInfo
    ): Promise<DiscordThreadInfo | null> {
        const parent = await this.up.discordClient.channels.fetch(
            link.discordChannelId
        );
        if (
            parent?.type !== ChannelType.GuildText &&
            parent?.type !== ChannelType.GuildAnnouncement
        ) {
            throw new Error(`${link.discordChannelId} cannot hold threads`);
        }
        const settings = {
            name: info.name,
            autoArchiveDuration: info.autoArchiveDuration as
                | ThreadAutoArchiveDuration
                | undefined,
            rateLimitPerUser: info.rateLimitPerUser,
        };
        const thread =
            info.private === true
                ? await this.startPrivate(parent, settings, info)
                : await parent.threads.create(settings);
        if (!thread) return null;
        return this.matchedInfo(thread, info, parent);
    }

    /** A private thread, or null when the bot may not start one there. */
    private async startPrivate(
        parent: TextChannel | NewsChannel,
        settings: GuildTextThreadCreateOptions<ChannelType.PrivateThread>,
        info: FluxerThreadInfo
    ): Promise<AnyThreadChannel | null> {
        if (parent.type !== ChannelType.GuildText) return null;
        if (!this.canStartPrivate(parent)) return null;
        const thread = await parent.threads.create({
            ...settings,
            type: ChannelType.PrivateThread,
            invitable: info.invitable === true,
        });
        if (thread.type === ChannelType.PrivateThread) return thread;
        // Never leave a private conversation's copy public.
        await thread.delete();
        return null;
    }
}

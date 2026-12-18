import { validMessageId } from '../modules/relay';
import { Routes, ThreadChannel as FluxerThreadChannel } from '@fluxerjs/core';
import { MessageType } from 'discord.js';
import type {
    HistoryReceipt,
    FluxerCopy,
    HistoryTarget,
    HistoryPorts,
    PayloadOptions,
    SendTarget,
    SourceMessage,
} from '../modules/history';
import { contentHash } from '../modules/history';
import { renderedMentions } from '../modules/history';
import { copyWebhook, NO_MENTIONS } from '../modules/history';
import type { RelayPayload } from '../modules/relay';
import { isNotFound } from '../core/platforms/notFound';
import { withoutNativeReply } from '../modules/relay';
import {
    type RelayPayloads,
    type DiscordMessage,
    authorGuildMembers,
    historyCopy,
} from './relayPayloads';

export class RelayHistoryPorts implements HistoryPorts {
    constructor(private readonly shared: RelayPayloads) {}
    private readonly up = this.shared.up;
    private readonly fluxer = this.shared.fluxer.bind(this.shared);
    private readonly authors = this.shared.authors;
    private readonly toFluxerPayload = this.shared.toFluxerPayload.bind(
        this.shared
    );
    readonly useOptOuts = this.shared.useOptOuts.bind(this.shared);

    private async discordHistory(discordId: string) {
        const channel = await this.up.discordClient.channels.fetch(discordId);
        if (!channel?.isTextBased() || !('messages' in channel)) {
            throw new Error(`${discordId} has no message history`);
        }
        return channel;
    }

    /** What a person writes, including slash-command and app replies. */
    private readonly copyableTypes: ReadonlySet<MessageType> = new Set([
        MessageType.Default,
        MessageType.Reply,
        MessageType.ChatInputCommand,
        MessageType.ContextMenuCommand,
    ]);

    describe(raw: unknown): SourceMessage {
        const m = raw as DiscordMessage;
        const repliedUserId = m.mentions.repliedUser?.id ?? null;
        return {
            id: m.id,
            authorId: m.author.id,
            createdAt: m.createdAt,
            copyable: this.copyableTypes.has(m.type),
            attachments: m.attachments.size,
            webhookId: m.webhookId ?? null,
            ownWebhook: this.fromOwnApp(m),
            // Discord sends the quoted message's author with a reply.
            reply:
                m.type === MessageType.Reply
                    ? { authorId: repliedUserId }
                    : null,
            reactions: m.reactions.cache.map((r) => ({
                name: r.emoji.id
                    ? `:${r.emoji.name ?? 'emoji'}:`
                    : (r.emoji.name ?? '?'),
                count: r.count,
            })),
            mentionIds: renderedMentions(
                m.content,
                m.mentions.users.keys(),
                repliedUserId
            ),
            raw: m,
        };
    }

    /**
     * Discord sets `application_id` on a message from an application-owned
     * webhook; the relay's bridge webhooks are made by this bot.
     */
    private fromOwnApp(m: DiscordMessage): boolean {
        const { discordClient } = this.up;
        const own = discordClient.application?.id ?? discordClient.user?.id;
        return Boolean(m.webhookId && own && m.applicationId === own);
    }

    async bridgeWebhookIds(discordChannelId: string): Promise<Set<string>> {
        const { discordClient } = this.up;
        const channel = await discordClient.channels
            .fetch(discordChannelId)
            .catch(() => null);
        if (!channel || !('fetchWebhooks' in channel)) return new Set();
        const hooks = await channel.fetchWebhooks().catch(() => null);
        if (!hooks) return new Set();
        // A display name is mutable and can also belong to an unrelated webhook.
        const me = discordClient.user?.id;
        const app = discordClient.application?.id ?? me;
        const owned = hooks.filter(
            (hook) =>
                (me !== undefined && hook.owner?.id === me) ||
                (app !== undefined && hook.applicationId === app)
        );
        return new Set(owned.keys());
    }

    async listMessages(
        discordId: string,
        afterId: string,
        limit: number
    ): Promise<SourceMessage[]> {
        const channel = await this.discordHistory(discordId);
        const page = await channel.messages.fetch({
            after: afterId,
            limit,
            cache: false,
        });
        return [...page.values()]
            .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
            .map((m) => this.describe(m));
    }

    async fetchMessage(
        discordId: string,
        messageId: string
    ): Promise<SourceMessage | null> {
        try {
            const channel = await this.discordHistory(discordId);
            const message = await channel.messages.fetch({
                message: messageId,
                cache: false,
                force: true,
            });
            return this.describe(message);
        } catch (error) {
            // Unknown Message, or its channel or thread is gone.
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    async newestMessageId(discordId: string): Promise<string | null> {
        const channel = await this.discordHistory(discordId);
        const page = await channel.messages.fetch({ limit: 1, cache: false });
        return page.first()?.id ?? null;
    }

    async payload(
        raw: unknown,
        guildLinkId: string,
        options: PayloadOptions = {}
    ): Promise<RelayPayload> {
        const message = raw as DiscordMessage;
        // The copy's name and avatar come from Message.member.
        const members = authorGuildMembers(message);
        if (members) await this.authors.load(members, message.author.id);
        // The transformer quotes a reply only when the message has a
        // reference, so a view without one leaves the quote out.
        const source = options.withoutReply
            ? (Object.create(message, {
                  reference: { value: null },
              }) as DiscordMessage)
            : message;
        // A history copy quotes its reply; a native one could ping.
        return this.toFluxerPayload(withoutNativeReply(source), guildLinkId);
    }

    /** Discord returns at most 50 pins per page. */
    private static readonly PIN_PAGE = 50;
    private static readonly MAX_PIN_PAGES = 5;

    async pinnedMessageIds(discordId: string): Promise<string[]> {
        const channel = await this.discordHistory(discordId);
        const pins: { id: string; at: number }[] = [];
        let before: number | undefined;
        for (let page = 0; page < RelayHistoryPorts.MAX_PIN_PAGES; page++) {
            const result = await channel.messages.fetchPins({
                before,
                limit: RelayHistoryPorts.PIN_PAGE,
                cache: false,
            });
            for (const pin of result.items) {
                pins.push({ id: pin.message.id, at: pin.pinnedTimestamp });
            }
            if (!result.hasMore || result.items.length === 0) break;
            before = result.items[result.items.length - 1].pinnedTimestamp;
        }
        return pins.sort((a, b) => a.at - b.at).map((p) => p.id);
    }

    async pinCopy(fluxerChannelId: string, fluxerMessageId: string) {
        await this.fluxer().rest.put(
            Routes.channelPinMessage(fluxerChannelId, fluxerMessageId)
        );
    }

    async sendCopy(
        target: HistoryTarget,
        payload: RelayPayload
    ): Promise<HistoryReceipt> {
        if (
            !validMessageId(target.destination) ||
            !validMessageId(target.webhook.id) ||
            (target.threadId !== null && target.threadId !== target.destination)
        )
            throw new Error('Invalid history destination');
        const sent = await this.up.webhookService.sendCopyViaFluxerWebhook(
            copyWebhook(this.fluxer(), target),
            payload
        );
        if (!sent.ok) throw sent.error;
        if (
            !validMessageId(sent.messageId) ||
            (sent.channelId != null && sent.channelId !== target.destination) ||
            (sent.webhookId != null && sent.webhookId !== target.webhook.id)
        )
            throw new Error('Invalid history receipt');
        return {
            messageId: sent.messageId,
            hash: contentHash(sent.sentContent),
        };
    }

    private copyRoute(target: SendTarget, messageId: string): string {
        const { id, token } = target.webhook;
        const thread = target.threadId
            ? `?thread_id=${encodeURIComponent(target.threadId)}`
            : '';
        return `${Routes.webhookExecute(id, token)}/messages/${messageId}${thread}`;
    }

    async editCopy(
        target: SendTarget,
        messageId: string,
        content: string
    ): Promise<void> {
        // Only the text changes, so the copy keeps its attachments.
        await this.fluxer().rest.patch(this.copyRoute(target, messageId), {
            body: { content, allowed_mentions: NO_MENTIONS },
            auth: false,
        });
    }

    async deleteCopy(target: SendTarget, messageId: string): Promise<void> {
        await this.fluxer().rest.delete(this.copyRoute(target, messageId), {
            auth: false,
        });
    }

    async recentFluxerMessages(
        target: string,
        limit: number
    ): Promise<FluxerCopy[]> {
        if (
            !validMessageId(target) ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100
        )
            throw new Error('Invalid history scan');
        const page = await this.fluxer().rest.get<unknown>(
            `${Routes.channelMessages(target)}?limit=${limit}`
        );
        if (!Array.isArray(page) || page.length > limit)
            throw new Error('Invalid history page');
        return page
            .map((row: unknown) => historyCopy(row, target))
            .sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1));
    }

    async relayedLiveFluxer(fluxerMessageId: string): Promise<boolean> {
        const link =
            await this.up.linkService.getMessageLinkByFluxerMessageId(
                fluxerMessageId
            );
        return link !== null && link !== undefined;
    }

    createImportWebhook(fluxerChannelId: string) {
        return this.up.webhookService.createFluxerWebhook(
            fluxerChannelId,
            'BananaFederation History Import'
        );
    }

    async threadState(discordThreadId: string) {
        const thread = await this.up.discordClient.channels.fetch(
            discordThreadId,
            { force: true }
        );
        if (!thread?.isThread()) {
            throw new Error(`${discordThreadId} is not a thread`);
        }
        return {
            archived: thread.archived ?? false,
            locked: thread.locked ?? false,
        };
    }

    async fluxerThreadState(fluxerThreadId: string) {
        const thread = await this.fluxer().channels.fetch(fluxerThreadId, {
            force: true,
        });
        if (!(thread instanceof FluxerThreadChannel)) {
            throw new Error(`Fluxer channel ${fluxerThreadId} is not a thread`);
        }
        return { archived: thread.archived, locked: thread.locked };
    }

    async linkCreatedAt(discordChannelId: string): Promise<Date | null> {
        const link =
            await this.up.linkService.getChannelLinkByDiscordChannelId(
                discordChannelId
            );
        if (!link) return null;
        const at = new Date(link.createdAt);
        return Number.isNaN(at.getTime()) ? null : at;
    }

    async relayedLive(discordMessageId: string): Promise<boolean> {
        const link =
            await this.up.linkService.getMessageLinkByDiscordMessageId(
                discordMessageId
            );
        return link !== null && link !== undefined;
    }
}

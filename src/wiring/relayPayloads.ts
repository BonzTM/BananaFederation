import type { MoveOutcome, VoiceTracker } from '../modules/afk-mover';
import { validMessageId, type FidelityRef } from '../modules/relay';
import {
    type Client as FluxerClient,
    type Message as FluxerMessage,
} from '@fluxerjs/core';
import { type Client as DiscordClient } from 'discord.js';
import type { FluxerCopy } from '../modules/history';
import { defuseMentions } from '../modules/history';
import type DiscordEntityResolver from '../core/platforms/entityResolver/DiscordEntityResolver';
import type FluxerEntityResolver from '../core/platforms/entityResolver/FluxerEntityResolver';
import type { LinkService } from '../modules/links';
import DiscordMessageTransformer from '../modules/relay/messageTransformer/DiscordMessageTransformer';
import FluxerMessageTransformer from '../modules/relay/messageTransformer/FluxerMessageTransformer';
import type { WebhookService } from '../modules/relay';
import {
    defuseContent,
    DEFAULT_COMMAND_PREFIX,
} from '../core/commands/commandPrefix';
import type { RelayPayload } from '../modules/relay';
import { AuthorMembers, type GuildMembers } from '../modules/relay';
import { fluxerAllowedMentions } from '../modules/threads';
import { NO_PINGS } from '../modules/relay';

export interface RelayServices {
    readonly fidelityRef: Readonly<FidelityRef>;
    readonly discordClient: DiscordClient;
    readonly fluxerClientRef: { readonly current: FluxerClient | null };
    readonly linkService: LinkService;
    readonly webhookService: WebhookService;
    readonly discordEntityResolver: DiscordEntityResolver;
    readonly fluxerEntityResolver: FluxerEntityResolver;
    /** Set when the AFK mover is on (src/modules/afk-mover). */
    readonly voiceTracker?: VoiceTracker;
    readonly countAfkMove?: (outcome: MoveOutcome) => void;
    /** The relay's command prefix; read from the environment when unset. */
    readonly commandPrefix?: string;
    /** Logs a problem that does not stop the work, such as a member lookup. */
    readonly warn?: (detail: string) => void;
}

/** A Discord message, as the relay's transformer takes it. */
export type DiscordMessage = Parameters<
    DiscordMessageTransformer['transformMessage']
>[0];

/**
 * The member cache of a message's guild, or null for a webhook's message,
 * which has no member.
 */
export function authorGuildMembers(
    message: DiscordMessage
): GuildMembers | null {
    const guild = message.guild;
    if (!guild || message.webhookId) return null;
    return {
        guildId: guild.id,
        isCached: (userId) => guild.members.cache.has(userId),
        fetch: (userId) => guild.members.fetch({ user: userId, cache: true }),
    };
}

export function historyCopy(value: unknown, target: string): FluxerCopy {
    if (!value || typeof value !== 'object')
        throw new Error('Invalid history message');
    const row = value as Record<string, unknown>;
    if (
        row.channel_id !== target ||
        !validMessageId(row.id) ||
        (row.webhook_id != null && !validMessageId(row.webhook_id)) ||
        typeof row.content !== 'string'
    )
        throw new Error('Invalid history message');
    return {
        id: row.id,
        webhookId: row.webhook_id ?? null,
        content: row.content,
    };
}

/** A first message older than this is marked with its original time. */
export const BACKFILL_AGE_MS = 10 * 60_000;

export class RelayPayloads {
    private readonly fromDiscord = new DiscordMessageTransformer(
        this.up.fidelityRef
    );
    private readonly fromFluxer = new FluxerMessageTransformer(
        this.up.fidelityRef
    );
    readonly authors: AuthorMembers;

    private readonly commandPrefix: string;

    constructor(readonly up: RelayServices) {
        this.commandPrefix = up.commandPrefix ?? DEFAULT_COMMAND_PREFIX;
        this.authors = new AuthorMembers((detail) => up.warn?.(detail));
    }

    fluxer(): FluxerClient {
        const client = this.up.fluxerClientRef.current;
        if (!client?.isReady()) throw new Error('Fluxer gateway is not ready');
        return client;
    }

    // ---- message formatting

    /** The payload with every ping off (src/modules/relay/fidelity). */
    quiet(payload: RelayPayload): RelayPayload {
        return {
            ...payload,
            fidelity: { ...payload.fidelity, pings: NO_PINGS },
        };
    }

    async toFluxerPayload(message: DiscordMessage, guildLinkId: string) {
        const { linkService, fluxerEntityResolver } = this.up;
        const guildLink = await linkService.getGuildLinkById(guildLinkId);
        const emojis = guildLink
            ? await fluxerEntityResolver.fetchEmojis(guildLink.fluxerGuildId)
            : [];
        const payload = await this.fromDiscord.transformMessage(
            message,
            emojis
        );
        // Every copy posted on Fluxer: a thread reply, an edit, a forum
        // starter or an imported message must not run as a command there.
        // Fidelity pings what the Discord message pinged; without it,
        // @everyone pings only when it did on Discord, as before.
        const pings = payload.fidelity?.pings ?? {
            ...NO_PINGS,
            everyone: fluxerAllowedMentions(message).parse.length > 0,
        };
        return {
            ...payload,
            content: defuseContent(payload.content, this.commandPrefix),
            fidelity: { ...payload.fidelity, pings },
        };
    }

    async toDiscordPayload(message: FluxerMessage, guildLinkId: string) {
        const { linkService, discordEntityResolver } = this.up;
        const guildLink = await linkService.getGuildLinkById(guildLinkId);
        const emojis = guildLink
            ? await discordEntityResolver.fetchEmojis(guildLink.discordGuildId)
            : [];
        return this.fromFluxer.transformMessage(message, emojis);
    }

    /** A starter as the relay formats it, pinging no one. */
    async starterPayload(
        guildId: string,
        message: DiscordMessage
    ): Promise<RelayPayload> {
        const guildLink =
            await this.up.linkService.getGuildLinkForDiscordGuild(guildId);
        const relayed = await this.toFluxerPayload(
            message,
            guildLink?.id ?? ''
        );
        return this.quiet({
            ...relayed,
            content: defuseMentions(relayed.content),
        });
    }

    private optOuts: ((discordUserId: string) => Promise<boolean>) | null =
        null;

    /**
     * Sets history's opt-out check, so an opted-out member's first message
     * of an old forum post shows a placeholder. Null removes it.
     */
    useOptOuts(check: ((discordUserId: string) => Promise<boolean>) | null) {
        this.optOuts = check;
    }

    async isOptedOut(discordUserId: string): Promise<boolean> {
        return this.optOuts ? this.optOuts(discordUserId) : false;
    }
}

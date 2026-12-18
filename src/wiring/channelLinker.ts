import { relayWebhookName } from '../core/platforms/relayWebhookName';
import type { ChannelLink } from '../modules/links';
import type { ChannelLinker, LinkedChannel } from '../modules/relay';
import type { FluxerWebhookSend } from '../modules/guild-sync';
import { type RelayServices } from './relayPayloads';

function toLinked(link: ChannelLink): LinkedChannel {
    return {
        id: link.id,
        guildLinkId: link.guildLinkId,
        discordChannelId: link.discordChannelId,
        fluxerChannelId: link.fluxerChannelId,
        discordWebhook: {
            id: link.discordWebhookId,
            token: link.discordWebhookToken,
        },
        fluxerWebhook: {
            id: link.fluxerWebhookId,
            token: link.fluxerWebhookToken,
        },
    };
}

export class RelayChannelLinker implements ChannelLinker {
    constructor(private readonly up: RelayServices) {}

    /** For the Fluxer writer: the relay's webhook send, with its file handling. */
    readonly sendViaFluxerWebhook: FluxerWebhookSend = (webhook, payload) =>
        this.up.webhookService.sendMessageViaFluxerWebhook(webhook, payload);

    async linkedDiscordChannels(discordGuildId: string): Promise<Set<string>> {
        const links =
            await this.up.linkService.getChannelLinksForDiscordGuild(
                discordGuildId
            );
        return new Set(links.map((link) => link.discordChannelId));
    }

    async byDiscordChannel(id: string): Promise<LinkedChannel | null> {
        const link =
            await this.up.linkService.getChannelLinkByDiscordChannelId(id);
        return link ? toLinked(link) : null;
    }

    async byFluxerChannel(id: string): Promise<LinkedChannel | null> {
        const link =
            await this.up.linkService.getChannelLinkByFluxerChannelId(id);
        return link ? toLinked(link) : null;
    }

    async link(
        guildLinkId: string,
        discordChannelId: string,
        fluxerChannelId: string
    ): Promise<void> {
        const { discordClient, webhookService, linkService } = this.up;
        // The relay's helper takes text channels only. Forums and
        // announcement channels have webhooks too.
        const channel = await discordClient.channels.fetch(discordChannelId);
        if (!channel || !('createWebhook' in channel)) {
            throw new Error('this Discord channel cannot have a webhook');
        }
        const discordHook = await channel.createWebhook({
            name: relayWebhookName('discord', discordChannelId),
        });
        if (!discordHook.token)
            throw new Error('Discord gave no webhook token');
        const discordWebhook = { id: discordHook.id, token: discordHook.token };
        let fluxerWebhook: { id: string; token: string } | null = null;
        try {
            fluxerWebhook = await webhookService.createFluxerWebhook(
                fluxerChannelId,
                relayWebhookName('fluxer', fluxerChannelId)
            );
            await linkService.createChannelLink({
                guildLinkId,
                discordChannelId,
                fluxerChannelId,
                discordWebhookId: discordWebhook.id,
                discordWebhookToken: discordWebhook.token,
                fluxerWebhookId: fluxerWebhook.id,
                fluxerWebhookToken: fluxerWebhook.token,
            });
        } catch (error) {
            // Leave no webhook behind for a link that was not saved.
            await this.dropWebhooks(discordWebhook, fluxerWebhook);
            throw error;
        }
    }

    private async dropWebhooks(
        discord: { id: string; token: string } | null,
        fluxer: { id: string; token: string } | null
    ): Promise<void> {
        const { webhookService } = this.up;
        if (discord) {
            await webhookService
                .deleteDiscordWebhook(discord.id, discord.token)
                .catch(() => undefined);
        }
        if (fluxer) {
            await webhookService
                .deleteFluxerWebhook(fluxer.id, fluxer.token)
                .catch(() => undefined);
        }
    }

    async unlink(discordChannelId: string): Promise<void> {
        const { linkService } = this.up;
        const link =
            await linkService.getChannelLinkByDiscordChannelId(
                discordChannelId
            );
        if (!link) return;
        const guildLink = await linkService.getGuildLinkById(link.guildLinkId);
        if (!guildLink) return;
        await linkService.removeChannelLinkForDiscord(
            guildLink.discordGuildId,
            link.linkId
        );
        const linked = toLinked(link);
        await this.dropWebhooks(linked.discordWebhook, linked.fluxerWebhook);
    }
}

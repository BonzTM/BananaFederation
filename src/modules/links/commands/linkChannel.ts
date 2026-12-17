import type { LinkWebhooks } from '../linkWebhooks';
import type { LinkService } from '../LinkService';
import { relayWebhookName } from '../../../core/platforms/relayWebhookName';

export async function linkChannel(
    webhookService: LinkWebhooks,
    linkService: LinkService,
    pending: {
        discordChannelId: string;
        fluxerChannelId: string;
        guildLinkId: string;
    }
) {
    const discordWebhook = await webhookService.createDiscordWebhook(
        pending.discordChannelId,
        relayWebhookName('discord', pending.discordChannelId)
    );
    const fluxerWebhook = await webhookService.createFluxerWebhook(
        pending.fluxerChannelId,
        relayWebhookName('fluxer', pending.fluxerChannelId)
    );
    await linkService.createChannelLink({
        guildLinkId: pending.guildLinkId,
        discordChannelId: pending.discordChannelId,
        fluxerChannelId: pending.fluxerChannelId,
        discordWebhookId: discordWebhook.id,
        discordWebhookToken: discordWebhook.token,
        fluxerWebhookId: fluxerWebhook.id,
        fluxerWebhookToken: fluxerWebhook.token,
    });
}

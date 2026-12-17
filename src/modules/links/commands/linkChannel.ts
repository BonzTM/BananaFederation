import { deleteWebhook } from './unlinkWebhooks';
import type Logger from '../../../core/logger/logger';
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
    },
    logger: Pick<typeof Logger, 'error'>
) {
    await linkService.assertChannelsAvailable(
        pending.discordChannelId,
        pending.fluxerChannelId
    );
    const discordWebhook = await webhookService.createDiscordWebhook(
        pending.discordChannelId,
        relayWebhookName('discord', pending.discordChannelId)
    );
    let fluxerWebhook;
    try {
        fluxerWebhook = await webhookService.createFluxerWebhook(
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
    } catch (error) {
        await deleteWebhook(
            webhookService,
            logger,
            'link rollback',
            'Discord',
            pending.discordChannelId,
            discordWebhook
        );
        if (fluxerWebhook)
            await deleteWebhook(
                webhookService,
                logger,
                'link rollback',
                'Fluxer',
                pending.fluxerChannelId,
                fluxerWebhook
            );
        throw error;
    }
}

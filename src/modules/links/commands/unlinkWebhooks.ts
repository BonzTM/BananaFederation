import type { LinkWebhooks } from '../linkWebhooks';
import type { ChannelLink } from '../db/entities/ChannelLink';

export async function deleteGuildWebhooks(
    webhookService: LinkWebhooks,
    channelLinks: ChannelLink[],
    logger: Pick<typeof import('../../../core/logger/logger').default, 'error'>
) {
    for (const link of channelLinks) {
        await webhookService
            .deleteDiscordWebhook(
                link.discordWebhookId,
                link.discordWebhookToken
            )
            .catch((err) =>
                logger.error(
                    'Failed to delete Discord webhook during guild unlink:',
                    err
                )
            );
        await webhookService
            .deleteFluxerWebhook(link.fluxerWebhookId, link.fluxerWebhookToken)
            .catch((err) =>
                logger.error(
                    'Failed to delete Fluxer webhook during guild unlink:',
                    err
                )
            );
    }
}

export async function deleteChannelWebhooks(
    webhookService: LinkWebhooks,
    pending: Pick<
        ChannelLink,
        | 'discordWebhookId'
        | 'discordWebhookToken'
        | 'fluxerWebhookId'
        | 'fluxerWebhookToken'
    >,
    logger: Pick<typeof import('../../../core/logger/logger').default, 'error'>
) {
    await webhookService
        .deleteDiscordWebhook(
            pending.discordWebhookId,
            pending.discordWebhookToken
        )
        .catch((err) =>
            logger.error(
                'Failed to delete Discord webhook during channel unlink:',
                err
            )
        );
    await webhookService
        .deleteFluxerWebhook(
            pending.fluxerWebhookId,
            pending.fluxerWebhookToken
        )
        .catch((err) =>
            logger.error(
                'Failed to delete Fluxer webhook during channel unlink:',
                err
            )
        );
}

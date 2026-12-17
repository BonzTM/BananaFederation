import type { LinkService } from './LinkService';
import type Logger from '../../core/logger/logger';
import type { LinkWebhooks } from './linkWebhooks';
import type { ChannelLink } from './db/entities/ChannelLink';

type ErrorLogger = Pick<typeof Logger, 'error'>;
type Cleanup = 'guild unlink' | 'channel unlink' | 'link rollback';

// SDK errors can carry authenticated request URLs in the stack or metadata.
function deletionError(error: unknown, token: string) {
    if (!(error instanceof Error)) return 'Unknown webhook deletion error';
    const message = error.message.replace(
        /https?:\/\/\S+|\/webhooks\/\S+/gi,
        '[redacted]'
    );
    return message.split(token).join('[redacted]').slice(0, 300);
}

export async function deleteWebhook(
    service: LinkWebhooks,
    logger: ErrorLogger,
    operation: Cleanup,
    platform: 'Discord' | 'Fluxer',
    channelId: string,
    webhook: { id: string; token: string }
) {
    try {
        if (platform === 'Discord')
            await service.deleteDiscordWebhook(webhook.id, webhook.token);
        else await service.deleteFluxerWebhook(webhook.id, webhook.token);
    } catch (error) {
        logger.error(
            `Failed to delete ${platform} webhook during ${operation}:`,
            {
                webhookId: webhook.id,
                channelId,
                error: deletionError(error, webhook.token),
            }
        );
    }
}

async function deleteGuildWebhooks(
    service: LinkWebhooks,
    links: ChannelLink[],
    logger: ErrorLogger
) {
    for (const link of links) {
        await deleteChannelWebhooks(service, link, logger, 'guild unlink');
    }
}

async function deleteChannelWebhooks(
    service: LinkWebhooks,
    link: ChannelLink,
    logger: ErrorLogger,
    operation: Cleanup = 'channel unlink'
) {
    await deleteWebhook(
        service,
        logger,
        operation,
        'Discord',
        link.discordChannelId,
        { id: link.discordWebhookId, token: link.discordWebhookToken }
    );
    await deleteWebhook(
        service,
        logger,
        operation,
        'Fluxer',
        link.fluxerChannelId,
        { id: link.fluxerWebhookId, token: link.fluxerWebhookToken }
    );
}

export async function unlinkGuild(
    service: LinkService,
    hooks: LinkWebhooks,
    logger: ErrorLogger,
    platform: 'Discord' | 'Fluxer',
    guildId: string,
    expectedId: string
) {
    const removed =
        platform === 'Discord'
            ? await service.removeGuildLinkFromDiscord(guildId, expectedId)
            : await service.removeGuildLinkFromFluxer(guildId, expectedId);
    await deleteGuildWebhooks(hooks, removed, logger);
}

export async function unlinkChannel(
    service: LinkService,
    hooks: LinkWebhooks,
    logger: ErrorLogger,
    platform: 'Discord' | 'Fluxer',
    guildId: string,
    linkId: string,
    expectedId: string
) {
    const removed =
        platform === 'Discord'
            ? await service.removeChannelLinkForDiscord(
                  guildId,
                  linkId,
                  expectedId
              )
            : await service.removeChannelLinkForFluxer(
                  guildId,
                  linkId,
                  expectedId
              );
    await deleteChannelWebhooks(hooks, removed, logger);
}

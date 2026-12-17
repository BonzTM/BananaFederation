import type { ChannelLink } from '../../db/entities/ChannelLink';
import { Message } from '@fluxerjs/core';
import MessageRelay from './MessageRelay';
import logger from '../../core/logger/logger';
import { formatJoinMessage } from '../../utils/formatJoinMessage';
import MessageQueueService, { toSerializable } from '../MessageQueueService';
import { WebhookMessageData, WebhookService } from '../WebhookService';
import DiscordEntityResolver from '../../core/platforms/entityResolver/DiscordEntityResolver';
import { LinkService } from '../LinkService';
import MessageTransformer from '../messageTransformer/MessageTransformer';
import MetricsService from '../../core/health/MetricsService';

export default class FluxerToDiscordMessageRelay extends MessageRelay<Message> {
    private readonly discordEntityResolver: DiscordEntityResolver;

    constructor({
        linkService,
        webhookService,
        messageTransformer,
        metricsService,
        queueService,
        discordEntityResolver,
    }: {
        linkService: LinkService;
        webhookService: WebhookService;
        messageTransformer: MessageTransformer<Message, WebhookMessageData>;
        metricsService?: MetricsService;
        queueService?: MessageQueueService;
        discordEntityResolver: DiscordEntityResolver;
    }) {
        super({
            linkService,
            webhookService,
            messageTransformer,
            metricsService,
            queueService,
        });
        this.discordEntityResolver = discordEntityResolver;
    }

    public async relayMessage(message: Message): Promise<void> {
        const linkService = this.getLinkService();

        const linkedChannel = await linkService.getChannelLinkByFluxerChannelId(
            message.channelId
        );
        if (
            !linkedChannel ||
            (message.webhookId &&
                message.webhookId === linkedChannel.fluxerWebhookId)
        )
            return;
        const guildLink = await linkService.getGuildLinkById(
            linkedChannel.guildLinkId
        );
        if (!guildLink) return;

        // Build payload before attempting send so it can be queued on failure
        let msg: WebhookMessageData;
        if (message.type === 7) {
            msg = {
                content: formatJoinMessage(
                    message.author.username +
                        '#' +
                        message.author.discriminator,
                    'fluxer'
                ),
                username: message.client.user?.username || 'BananaFederation',
                avatarURL: message.client.user?.avatarURL() || '',
            };
        } else {
            const discordEmojis = await this.discordEntityResolver.fetchEmojis(
                guildLink.discordGuildId
            );
            msg = await this.getMessageTransformer().transformMessage(
                message,
                discordEmojis
            );
        }

        if (this.queueService && message.type !== 7) {
            await this.queueService.submit(
                {
                    direction: 'fluxer_to_discord',
                    sourceMessageId: message.id,
                    channelLinkId: linkedChannel.id,
                    payload: msg,
                },
                this.getWebhookService(),
                linkService
            );
            return;
        }
        await this.deliver(message, linkedChannel, msg);
    }

    private async deliver(
        message: Message,
        linkedChannel: ChannelLink,
        msg: WebhookMessageData
    ) {
        const webhookService = this.getWebhookService();
        const linkService = this.getLinkService();
        let delivered: string | undefined;
        try {
            const webhook = await webhookService.getDiscordWebhook(
                linkedChannel.discordWebhookId,
                linkedChannel.discordWebhookToken
            );
            if (!webhook) throw new Error('Discord webhook missing');

            const { messageId: webhookMessageId } =
                await webhookService.sendMessageViaDiscordWebhook(webhook, msg);

            if (message.type !== 7) {
                delivered = webhookMessageId;
                await linkService.createMessageLink({
                    discordMessageId: webhookMessageId,
                    fluxerMessageId: message.id,
                    guildLinkId: linkedChannel.guildLinkId,
                    channelLinkId: linkedChannel.id,
                });
            }
            this.metricsService?.messagesRelayed.inc({
                direction: 'fluxer_to_discord',
            });
        } catch (error) {
            logger.error(`Delivery to Discord failed for source ${message.id}`);
            this.metricsService?.messageRelayErrors.inc({
                direction: 'fluxer_to_discord',
            });
            if (!this.queueService) throw error;
            await this.queueService.enqueue(
                'fluxer_to_discord',
                linkedChannel.id,
                message.id,
                toSerializable(msg),
                delivered
            );
        }
    }
}

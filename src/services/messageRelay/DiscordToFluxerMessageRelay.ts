import type { ChannelLink } from '../../db/entities/ChannelLink';
import { Message, MessageType, OmitPartialGroupDMChannel } from 'discord.js';
import MessageRelay from './MessageRelay';
import logger from '../../core/logger/logger';
import {
    isFluxerApiBlockError,
    isFluxerApiBlocked,
    markFluxerApiBlocked,
} from '../../core/platforms/fluxerApiGuard';
import { formatJoinMessage } from '../../utils/formatJoinMessage';
import MessageQueueService, { toSerializable } from '../MessageQueueService';
import { WebhookMessageData, WebhookService } from '../WebhookService';
import FluxerEntityResolver from '../../core/platforms/entityResolver/FluxerEntityResolver';
import { LinkService } from '../LinkService';
import MessageTransformer from '../messageTransformer/MessageTransformer';
import MetricsService from '../../core/health/MetricsService';

export default class DiscordToFluxerMessageRelay extends MessageRelay<
    OmitPartialGroupDMChannel<Message<boolean>>
> {
    private readonly fluxerEntityResolver: FluxerEntityResolver;

    constructor({
        linkService,
        webhookService,
        messageTransformer,
        metricsService,
        queueService,
        fluxerEntityResolver,
    }: {
        linkService: LinkService;
        webhookService: WebhookService;
        messageTransformer: MessageTransformer<
            OmitPartialGroupDMChannel<Message<boolean>>,
            WebhookMessageData
        >;
        metricsService?: MetricsService;
        queueService?: MessageQueueService;
        fluxerEntityResolver: FluxerEntityResolver;
    }) {
        super({
            linkService,
            webhookService,
            messageTransformer,
            metricsService,
            queueService,
        });
        this.fluxerEntityResolver = fluxerEntityResolver;
    }

    public async relayMessage(
        message: OmitPartialGroupDMChannel<Message<boolean>>
    ): Promise<void> {
        const linkService = this.getLinkService();

        const linkedChannel =
            await linkService.getChannelLinkByDiscordChannelId(
                message.channelId
            );
        if (
            !linkedChannel ||
            (message.webhookId &&
                message.webhookId === linkedChannel.discordWebhookId)
        )
            return;
        const guildLink = await linkService.getGuildLinkById(
            linkedChannel.guildLinkId
        );
        if (!guildLink) return;

        const msg = await this.payload(message, guildLink.fluxerGuildId);
        if (isFluxerApiBlocked()) {
            logger.debug(
                `Fluxer API blocked, queueing message ${message.id} without sending`
            );
            if (!this.queueService)
                throw new Error('Fluxer unavailable while queue disabled');
            await this.queueService.enqueue(
                'discord_to_fluxer',
                linkedChannel.id,
                message.id,
                toSerializable(msg)
            );
            return;
        }

        if (this.queueService && message.type !== MessageType.UserJoin) {
            await this.queueService.submit(
                {
                    direction: 'discord_to_fluxer',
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

    private async payload(
        message: OmitPartialGroupDMChannel<Message<boolean>>,
        guildId: string
    ) {
        // Build payload before attempting send so it can be queued on failure
        let msg: WebhookMessageData;
        if (message.type === MessageType.UserJoin) {
            msg = {
                content: formatJoinMessage(message.author.username, 'discord'),
                username: message.client.user?.username || 'BananaFederation',
                avatarURL: message.client.user?.avatarURL() || '',
            };
        } else {
            const fluxerEmojis =
                await this.fluxerEntityResolver.fetchEmojis(guildId);
            msg = await this.getMessageTransformer().transformMessage(
                message,
                fluxerEmojis
            );
        }

        return msg;
    }

    private async deliver(
        message: OmitPartialGroupDMChannel<Message<boolean>>,
        linkedChannel: ChannelLink,
        msg: WebhookMessageData
    ) {
        const webhookService = this.getWebhookService();
        const linkService = this.getLinkService();
        // what is queued on failure; never a field Fluxer rejected.
        let queued = msg;
        let delivered: string | undefined;
        try {
            const webhook = await webhookService.getFluxerWebhook(
                linkedChannel.fluxerWebhookId,
                linkedChannel.fluxerWebhookToken
            );

            const sent = await webhookService.sendCopyViaFluxerWebhook(
                webhook,
                msg
            );
            queued = sent.payload;
            if (!sent.ok) throw sent.error;
            const webhookMessageId = sent.messageId;

            if (message.type !== MessageType.UserJoin) {
                delivered = webhookMessageId;
                await linkService.createMessageLink({
                    discordMessageId: message.id,
                    fluxerMessageId: webhookMessageId,
                    guildLinkId: linkedChannel.guildLinkId,
                    channelLinkId: linkedChannel.id,
                });
            }
            this.metricsService?.messagesRelayed.inc({
                direction: 'discord_to_fluxer',
            });
        } catch (error) {
            if (isFluxerApiBlockError(error)) markFluxerApiBlocked();
            logger.error(`Delivery to Fluxer failed for source ${message.id}`);
            this.metricsService?.messageRelayErrors.inc({
                direction: 'discord_to_fluxer',
            });
            if (!this.queueService) throw error;
            await this.queueService.enqueue(
                'discord_to_fluxer',
                linkedChannel.id,
                message.id,
                toSerializable(queued),
                delivered
            );
        }
    }
}

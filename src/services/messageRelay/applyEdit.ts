import type { LinkService } from '../LinkService';
import type MessageQueueService from '../MessageQueueService';
import type { Direction } from '../relayAttempt';
import type { WebhookMessageData, WebhookService } from '../WebhookService';
import { isFluxerApiBlocked } from '../../core/platforms/fluxerApiGuard';

interface Edit {
    direction: Direction;
    sourceId: string;
    links: LinkService;
    queue?: MessageQueueService;
    webhooks: WebhookService;
    render: (guildId: string) => Promise<WebhookMessageData>;
}

// Resolve an edit once, after any outstanding receipt is linked.
export async function applyEdit(edit: Edit) {
    const { direction, sourceId, links, queue, render } = edit;
    if (await queue?.beforeChange(direction, sourceId, links, render)) return;
    const toFluxer = direction === 'discord_to_fluxer';
    const message = toFluxer
        ? await links.getMessageLinkByDiscordMessageId(sourceId)
        : await links.getMessageLinkByFluxerMessageId(sourceId);
    if (!message) return;
    const channel = await links.getChannelLinkById(message.channelLinkId);
    if (!channel) return;
    const guild = await links.getGuildLinkById(channel.guildLinkId);
    if (!guild) return;
    const { webhooks } = edit;
    if (toFluxer) {
        if (isFluxerApiBlocked()) throw new Error('Fluxer blocked during edit');
        const hook = await webhooks.getFluxerWebhook(
            channel.fluxerWebhookId,
            channel.fluxerWebhookToken
        );
        if (!hook) throw new Error('Fluxer webhook missing');
        await webhooks.editMessageViaFluxerWebhook(
            hook,
            message.fluxerMessageId,
            await render(guild.fluxerGuildId)
        );
        return;
    }
    const hook = await webhooks.getDiscordWebhook(
        channel.discordWebhookId,
        channel.discordWebhookToken
    );
    if (!hook) throw new Error('Discord webhook missing');
    await webhooks.editMessageViaDiscordWebhook(
        hook,
        message.discordMessageId,
        await render(guild.discordGuildId)
    );
}

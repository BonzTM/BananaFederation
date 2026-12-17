import { Message, MessageAttachmentFlags } from '@fluxerjs/core';
import MessageTransformer from './MessageTransformer';
import { WebhookMessageData } from '../WebhookService';
// breakMentions runs through the fidelity view.
import { sanitizeMentions } from '../sanitizeMentions';
import { buildFluxerStickerUrl } from '../buildStickerUrl';
import WebhookEmbed from '../WebhookEmbed';
import { GeneralEmoji } from './emojis';
// mentions, pings and names (src/modules/relay/fidelity).
import {
    fluxerFidelity,
    NO_FIDELITY,
    type FidelityView,
} from '../fidelity/hooks';

export default class FluxerMessageTransformer extends MessageTransformer<
    Message,
    WebhookMessageData
> {
    private sanitizeContent(
        message: Message,
        fidelity: FidelityView = NO_FIDELITY
    ): string {
        // spares the mentions fidelity lets ping.
        return fidelity.breakMentions(
            sanitizeMentions(message.content, {
                mapMention: fidelity.mention,
                resolveUser: (id) => {
                    const user = message.client.users.get(id);
                    return user ? user.username : null;
                },
                resolveRole: (id) => {
                    if (!message.guild) return null;
                    const role = message.guild.roles.get(id);
                    return role ? role.name : null;
                },
                resolveChannel: (id) => {
                    const channel = message.client.channels.get(id);
                    return channel ? channel.name : null;
                },
            })
        );
    }

    private buildAttachments(message: Message) {
        const attachments = message.attachments
            .filter(
                (attachment) =>
                    attachment.url !== null &&
                    attachment.url !== undefined &&
                    attachment.url !== '' &&
                    !!attachment.url
            )
            .map((attachment) => ({
                url: attachment.url!,
                name: attachment.filename || 'attachment',
                spoiler:
                    attachment.flags &&
                    attachment.flags & MessageAttachmentFlags.IS_SPOILER
                        ? true
                        : false,
            }));

        message.stickers.forEach((sticker) => {
            attachments.push({
                url: buildFluxerStickerUrl(
                    sticker.id,
                    sticker.animated || false,
                    160
                ),
                name: sticker.name + '.webp',
                spoiler: false,
            });
        });

        return attachments;
    }

    private buildEmbeds(message: Message) {
        const embeds: WebhookEmbed[] = message.embeds.map((embed) =>
            WebhookEmbed.fromFluxerEmbed(embed)
        );

        if (message.referencedMessage) {
            const content = this.sanitizeContent(message.referencedMessage);
            embeds.unshift(
                new WebhookEmbed({
                    description: `${content}`,
                    color: 0x252529,
                    author: {
                        name: message.referencedMessage.author.username + ' ↩️',
                        iconURL:
                            message.referencedMessage.author.avatarURL() ||
                            undefined,
                    },
                    timestamp: null,
                })
            );
        }

        return embeds;
    }

    public async transformMessage(
        message: Message,
        discordEmojis: GeneralEmoji[] = []
    ): Promise<WebhookMessageData> {
        const fidelity = await fluxerFidelity(this.fidelityRef, message);
        const sanitizedContent = this.sanitizeContent(message, fidelity);
        const emojiReplacedContent = this.replaceEmojis(
            fidelity.emojis(sanitizedContent, discordEmojis),
            discordEmojis
        );

        const attachments = this.buildAttachments(message);
        const embeds = this.buildEmbeds(message);

        return fidelity.finish({
            content: emojiReplacedContent,
            username: message.author.username,
            avatarURL: message.author.avatarURL() || '',
            attachments: attachments,
            embeds,
        });
    }
}

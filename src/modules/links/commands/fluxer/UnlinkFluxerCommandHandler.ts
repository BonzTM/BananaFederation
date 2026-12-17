import {
    Client,
    EmbedBuilder,
    Message,
    PermissionsBitField,
} from '@fluxerjs/core';
import { LinkService } from '../../LinkService';
import type { LinkWebhooks } from '../../linkWebhooks';
import FluxerCommandHandler from '../../../../core/commands/FluxerCommandHandler';
import { COMMAND_PREFIX } from '../../../../core/config/env';
import logger from '../../../../core/logger/logger';
import { EmbedColors } from '../../../../core/commands/embeds';
import { PendingActions } from '../pendingActions';
import type { ChannelLink } from '../../db/entities/ChannelLink';
import { deleteGuildWebhooks, deleteChannelWebhooks } from '../unlinkWebhooks';

type Footer = ReturnType<UnlinkFluxerCommandHandler['footer']>;

type PendingUnlink =
    | { type: 'guild'; discordGuildId: string }
    | {
          type: 'channel';
          linkId: string;
          discordChannelId: string;
          fluxerChannelId: string;
          discordWebhookId: string;
          discordWebhookToken: string;
          fluxerWebhookId: string;
          fluxerWebhookToken: string;
      };

export default class UnlinkFluxerCommandHandler extends FluxerCommandHandler {
    private pending = new PendingActions<PendingUnlink>();

    constructor(
        client: Client,
        private readonly linkService: LinkService,
        private readonly webhookService: LinkWebhooks
    ) {
        super(client);
    }

    public async handleCommand(
        message: Message,
        _command: string,
        ...args: string[]
    ): Promise<void> {
        const footer = this.footer(message);

        // Confirm flow
        if (args[0]?.toLowerCase() === 'confirm') {
            return this.confirm(message, footer);
        }

        // Detection phase
        const id = args[0];
        if (!id) {
            return this.showUsage(message, footer);
        }
        return this.detect(message, footer, id);
    }

    private async showUsage(message: Message, footer: Footer) {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Usage: \`${COMMAND_PREFIX}unlink <id>\`\n` +
                            `> Provide the Discord guild ID to unbridge servers, or a Discord channel ID to remove a channel link.\n` +
                            `> Then run \`${COMMAND_PREFIX}unlink confirm\` to proceed.\n` +
                            `> Use \`${COMMAND_PREFIX}list\` to see active links and their IDs.`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async confirm(message: Message, footer: Footer) {
        const pending = this.pending.takePending(message.author.id);
        if (!pending) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `No pending unlink action. Run \`${COMMAND_PREFIX}unlink <id>\` first.`
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
            return;
        }

        if (pending.type === 'guild') {
            return this.confirmGuild(message, footer);
        }
        return this.confirmChannel(message, footer, pending);
    }

    private async confirmGuild(message: Message, footer: Footer) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageGuild,
                'Manage Guild'
            ))
        )
            return;
        try {
            // Clean up webhooks for all channel links before removing the guild link
            const channelLinks = await this.linkService
                .getChannelLinksForFluxerGuild(message.guildId!)
                .catch(() => []);
            await deleteGuildWebhooks(
                this.webhookService,
                channelLinks,
                logger
            );
            await this.linkService.removeGuildLinkFromFluxer(message.guildId!);
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `Server bridge removed. All channel links have been deleted.`
                        )
                        .setColor(EmbedColors.Success)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
        } catch (err: unknown) {
            await this.reportGuildFailure(message, footer, err);
        }
    }

    private async reportGuildFailure(
        message: Message,
        footer: Footer,
        err: unknown
    ) {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Failed to unlink guild: ${(err as Error).message}`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
        logger.error('Unlink guild failed:', err);
    }

    private async confirmChannel(
        message: Message,
        footer: Footer,
        pending: Extract<PendingUnlink, { type: 'channel' }>
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;
        try {
            await deleteChannelWebhooks(this.webhookService, pending, logger);
            await this.linkService.removeChannelLinkForFluxer(
                message.guildId!,
                pending.linkId
            );
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(`Channel bridge removed.`)
                        .setColor(EmbedColors.Success)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
        } catch (err: unknown) {
            await this.reportChannelFailure(message, footer, err);
        }
    }

    private async reportChannelFailure(
        message: Message,
        footer: Footer,
        err: unknown
    ) {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Failed to unlink channel: ${(err as Error).message}`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
        logger.error('Unlink channel failed:', err);
    }

    private async detect(message: Message, footer: Footer, id: string) {
        // 1. Check if ID matches a guild link by Discord guild ID
        const guildLink = await this.linkService
            .getGuildLinkForDiscordGuild(id)
            .catch(() => null);
        if (guildLink) {
            return this.promptGuild(message, footer, id);
        }
        // 2. Check if ID matches a channel link by Discord channel ID
        const channelLink = await this.linkService
            .getChannelLinkByDiscordChannelId(id)
            .catch(() => null);
        if (channelLink) {
            return this.promptChannel(message, footer, id, channelLink);
        }
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `No active link found for ID \`${id}\`.\n` +
                            `Use \`${COMMAND_PREFIX}list\` to see active links.`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async promptGuild(message: Message, footer: Footer, id: string) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageGuild,
                'Manage Guild'
            ))
        )
            return;
        this.pending.setPending(message.author.id, {
            type: 'guild',
            discordGuildId: id,
        });
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `This will remove the bridge between this Fluxer server and Discord guild \`${id}\`, ` +
                            `including **all** channel links.\n` +
                            `Run \`${COMMAND_PREFIX}unlink confirm\` to proceed.`
                    )
                    .setColor(EmbedColors.Warning)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async promptChannel(
        message: Message,
        footer: Footer,
        id: string,
        channelLink: ChannelLink
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;
        this.pending.setPending(message.author.id, {
            type: 'channel',
            linkId: channelLink.linkId,
            discordChannelId: id,
            fluxerChannelId: channelLink.fluxerChannelId,
            discordWebhookId: channelLink.discordWebhookId,
            discordWebhookToken: channelLink.discordWebhookToken,
            fluxerWebhookId: channelLink.fluxerWebhookId,
            fluxerWebhookToken: channelLink.fluxerWebhookToken,
        });
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `This will remove the channel bridge for Discord channel \`${id}\` ↔ <#${channelLink.fluxerChannelId}>.\n` +
                            `Run \`${COMMAND_PREFIX}unlink confirm\` to proceed.`
                    )
                    .setColor(EmbedColors.Warning)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }
}

import { parseGuildCode, type GuildRequests } from '../guildRequests';
import {
    Client,
    EmbedBuilder,
    Message,
    PermissionsBitField,
} from '@fluxerjs/core';
import { LinkService } from '../../LinkService';
import type { LinkWebhooks } from '../../linkWebhooks';
import DiscordEntityResolver from '../../../../core/platforms/entityResolver/DiscordEntityResolver';
import FluxerCommandHandler from '../../../../core/commands/FluxerCommandHandler';
import { COMMAND_PREFIX } from '../../../../core/config/env';
import logger from '../../../../core/logger/logger';
import { EmbedColors } from '../../../../core/commands/embeds';
import { PendingActions } from '../pendingActions';
import type { GuildLink } from '../../db/entities/GuildLink';
import { linkChannel } from '../../linkChannel';

type Footer = ReturnType<LinkFluxerCommandHandler['footer']>;

type PendingLink = {
    type: 'channel';
    discordChannelId: string;
    channelName: string;
    guildLinkId: string;
    fluxerChannelId: string;
};

export default class LinkFluxerCommandHandler extends FluxerCommandHandler {
    private pending = new PendingActions<PendingLink>();

    constructor(
        client: Client,
        private readonly linkService: LinkService,
        private readonly webhookService: LinkWebhooks,
        private readonly discordEntityResolver: DiscordEntityResolver,
        private readonly requests: GuildRequests
    ) {
        super(client);
    }

    public async handleCommand(
        message: Message,
        _command: string,
        ...args: string[]
    ): Promise<void> {
        const footer = this.footer(message);

        if (args[0]?.toLowerCase() === 'accept')
            return this.acceptGuild(
                message,
                footer,
                args.length === 2 ? args[1] : ''
            );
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
                        `Usage: \`${COMMAND_PREFIX}link <id>\`\n` +
                            `> Provide a Discord guild ID to bridge servers, or a Discord channel ID to bridge channels.\n` +
                            `> Servers: Manage Guild on both sides. Run \`${COMMAND_PREFIX}link accept <code>\` in the target server within 10 minutes.\n> Channels: run \`${COMMAND_PREFIX}link confirm\`.`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async confirm(message: Message, footer: Footer) {
        const pending = this.pending.takePending(
            message.guildId,
            message.author.id
        );
        if (!pending) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `No pending link action. Run \`${COMMAND_PREFIX}link <id>\` first.`
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
            return;
        }

        return this.confirmChannel(message, footer, pending);
    }

    private async acceptGuild(message: Message, footer: Footer, input: string) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageGuild,
                'Manage Guild'
            ))
        )
            return;
        const code = parseGuildCode(input);
        if (!code) return this.showUsage(message, footer);
        const source =
            message.guildId &&
            this.requests.take('Fluxer', message.guildId, code);
        if (!source)
            return this.guildNotice(
                message,
                footer,
                'Invalid or expired link code.',
                EmbedColors.Error
            );
        try {
            await this.linkService.createGuildLink(source, message.guildId!);
        } catch (err: unknown) {
            return this.reportGuildFailure(message, footer, err);
        }
        await this.reportGuildSuccess(message, footer, source);
    }

    private async reportGuildSuccess(
        message: Message,
        footer: Footer,
        source: string
    ) {
        const guild = await this.discordEntityResolver
            .fetchGuild(source)
            .catch(() => null);
        const name = guild?.name?.trim();
        const label = name ? `**${name}**` : `\`${source}\``;
        await this.guildNotice(
            message,
            footer,
            `This Fluxer server is now bridged with Discord guild ${label}.\n` +
                `Use \`${COMMAND_PREFIX}link <discord-channel-id>\` in any channel to start linking channels.`,
            EmbedColors.Success
        );
    }

    private async guildNotice(
        message: Message,
        footer: Footer,
        description: string,
        color: number
    ) {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(description)
                    .setColor(color)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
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
                        `Failed to link guild: ${(err as Error).message}`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
        logger.error('Link guild failed:', err);
    }

    private async confirmChannel(
        message: Message,
        footer: Footer,
        pending: PendingLink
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
            const current = await this.linkService.getGuildLinkForFluxerGuild(
                message.guildId!
            );
            if (!current || current.id !== pending.guildLinkId)
                throw new Error('Guild not linked');
            await linkChannel(
                this.webhookService,
                this.linkService,
                pending,
                logger
            );
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `Linked this channel ↔ **#${pending.channelName}** on Discord successfully.`
                        )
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
                        `Failed to link channel: ${(err as Error).message}`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
        logger.error('Link channel failed:', err);
    }

    private async detect(message: Message, footer: Footer, id: string) {
        // 1. Try Discord guild
        const discordGuild = await this.discordEntityResolver
            .fetchGuild(id)
            .catch(() => null);
        if (discordGuild) {
            const allowed = await this.linkService
                .canPreviewGuild('Fluxer', message.guildId!, id)
                .catch(() => false);
            if (allowed)
                return this.promptGuild(message, footer, id, discordGuild);
        }
        // 2. Try Discord channel (requires existing guild link)
        const guildLink = await this.linkService
            .getGuildLinkForFluxerGuild(message.guildId!)
            .catch(() => null);
        if (guildLink) {
            const discordChannel = await this.discordEntityResolver
                .fetchChannel(guildLink.discordGuildId, id)
                .catch(() => null);
            if (!discordGuild && discordChannel) {
                return this.promptChannel(
                    message,
                    footer,
                    id,
                    guildLink,
                    discordChannel
                );
            }
        }
        return this.reportMissing(message, footer, id, guildLink);
    }

    private async promptGuild(
        message: Message,
        footer: Footer,
        id: string,
        discordGuild: NonNullable<
            Awaited<ReturnType<DiscordEntityResolver['fetchGuild']>>
        >
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageGuild,
                'Manage Guild'
            ))
        )
            return;
        const code =
            message.guildId &&
            this.requests.request('Fluxer', message.guildId, id);
        if (!code)
            return this.guildNotice(
                message,
                footer,
                'Could not create a link request. Check the ID or try again later.',
                EmbedColors.Error
            );
        await this.guildNotice(
            message,
            footer,
            `Found Discord guild **${discordGuild.name}**.\nSomeone with Manage Guild in that server must run \`${COMMAND_PREFIX}link accept ${code}\` there within 10 minutes.`,
            EmbedColors.Warning
        );
    }

    private async promptChannel(
        message: Message,
        footer: Footer,
        id: string,
        guildLink: GuildLink,
        discordChannel: NonNullable<
            Awaited<ReturnType<DiscordEntityResolver['fetchChannel']>>
        >
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;
        const channelName =
            'name' in discordChannel
                ? ((discordChannel as { name?: string }).name ?? id)
                : id;
        this.pending.setPending(message.guildId, message.author.id, {
            type: 'channel',
            discordChannelId: id,
            channelName,
            guildLinkId: guildLink.id,
            fluxerChannelId: message.channelId,
        });
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Found Discord channel **#${channelName}**.\n` +
                            `Run \`${COMMAND_PREFIX}link confirm\` to link this channel to it.`
                    )
                    .setColor(EmbedColors.Warning)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async reportMissing(
        message: Message,
        footer: Footer,
        id: string,
        guildLink: GuildLink | null
    ) {
        // 3. Nothing found
        const hint = guildLink
            ? ''
            : ` (Link a Discord guild first with \`${COMMAND_PREFIX}link <discord-guild-id>\`)`;
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Could not find a Discord guild or channel with ID \`${id}\`.${hint}`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }
}

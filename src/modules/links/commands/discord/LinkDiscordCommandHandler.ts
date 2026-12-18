import { parseGuildCode, type GuildRequests } from '../guildRequests';
import { Client, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { LinkService } from '../../LinkService';
import type { LinkWebhooks } from '../../linkWebhooks';
import FluxerEntityResolver from '../../../../core/platforms/entityResolver/FluxerEntityResolver';
import DiscordCommandHandler, {
    DiscordCommandHandlerMessage,
} from '../../../../core/commands/DiscordCommandHandler';
import { COMMAND_PREFIX } from '../../../../core/config/env';
import logger from '../../../../core/logger/logger';
import { EmbedColors } from '../../../../core/commands/embeds';
import { PendingActions } from '../pendingActions';
import type { GuildLink } from '../../db/entities/GuildLink';
import { linkChannel } from '../../linkChannel';

type Footer = ReturnType<LinkDiscordCommandHandler['footer']>;

type PendingLink = {
    type: 'channel';
    fluxerChannelId: string;
    channelName: string;
    guildLinkId: string;
    discordChannelId: string;
};

export default class LinkDiscordCommandHandler extends DiscordCommandHandler {
    private pending = new PendingActions<PendingLink>();

    constructor(
        client: Client,
        private readonly linkService: LinkService,
        private readonly webhookService: LinkWebhooks,
        private readonly fluxerEntityResolver: FluxerEntityResolver,
        private readonly requests: GuildRequests
    ) {
        super(client);
    }

    public async handleCommand(
        message: DiscordCommandHandlerMessage,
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

    private async showUsage(
        message: DiscordCommandHandlerMessage,
        footer: Footer
    ) {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Usage: \`${COMMAND_PREFIX}link <id>\`\n` +
                            `> Provide a Fluxer guild ID to bridge servers, or a Fluxer channel ID to bridge channels.\n` +
                            `> Servers: Manage Guild on both sides. Run \`${COMMAND_PREFIX}link accept <code>\` in the target server within 10 minutes.\n> Channels: run \`${COMMAND_PREFIX}link confirm\`.`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async confirm(
        message: DiscordCommandHandlerMessage,
        footer: Footer
    ) {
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

    private async acceptGuild(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        input: string
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionFlagsBits.ManageGuild,
                'Manage Guild'
            ))
        )
            return;
        const code = parseGuildCode(input);
        if (!code) return this.showUsage(message, footer);
        const source =
            message.guildId &&
            this.requests.take('Discord', message.guildId, code);
        if (!source)
            return this.guildNotice(
                message,
                footer,
                'Invalid or expired link code.',
                EmbedColors.Error
            );
        try {
            await this.linkService.createGuildLink(message.guildId!, source);
        } catch (err: unknown) {
            return this.reportGuildFailure(message, footer, err);
        }
        await this.reportGuildSuccess(message, footer, source);
    }

    private async reportGuildSuccess(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        source: string
    ) {
        const guild = await this.fluxerEntityResolver
            .fetchGuild(source)
            .catch(() => null);
        const name = guild?.name?.trim();
        const label = name ? `**${name}**` : `\`${source}\``;
        await this.guildNotice(
            message,
            footer,
            `This Discord server is now bridged with Fluxer guild ${label}.\n` +
                `Use \`${COMMAND_PREFIX}link <fluxer-channel-id>\` in any channel to start linking channels.`,
            EmbedColors.Success
        );
    }

    private async guildNotice(
        message: DiscordCommandHandlerMessage,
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
        message: DiscordCommandHandlerMessage,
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
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        pending: PendingLink
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionFlagsBits.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;
        try {
            const current = await this.linkService.getGuildLinkForDiscordGuild(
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
                            `Linked <#${pending.discordChannelId}> ↔ **#${pending.channelName}** successfully.`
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
        message: DiscordCommandHandlerMessage,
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

    private async detect(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        id: string
    ) {
        // 1. Try Fluxer guild
        const fluxerGuild = await this.fluxerEntityResolver
            .fetchGuild(id)
            .catch(() => null);
        if (fluxerGuild) {
            const allowed = await this.linkService
                .canPreviewGuild('Discord', message.guildId!, id)
                .catch(() => false);
            if (allowed)
                return this.promptGuild(message, footer, id, fluxerGuild);
        }
        // 2. Try Fluxer channel (requires existing guild link)
        const guildLink = await this.linkService
            .getGuildLinkForDiscordGuild(message.guildId!)
            .catch(() => null);
        if (guildLink) {
            const fluxerChannel = await this.fluxerEntityResolver
                .fetchChannel(guildLink.fluxerGuildId, id)
                .catch(() => null);
            if (!fluxerGuild && fluxerChannel) {
                return this.promptChannel(
                    message,
                    footer,
                    id,
                    guildLink,
                    fluxerChannel
                );
            }
        }
        return this.reportMissing(message, footer, id, guildLink);
    }

    private async promptGuild(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        id: string,
        fluxerGuild: NonNullable<
            Awaited<ReturnType<FluxerEntityResolver['fetchGuild']>>
        >
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionFlagsBits.ManageGuild,
                'Manage Guild'
            ))
        )
            return;
        const guildName = (fluxerGuild as { name?: string }).name ?? id;
        const code =
            message.guildId &&
            this.requests.request('Discord', message.guildId, id);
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
            `Found Fluxer guild **${guildName}**.\nSomeone with Manage Guild in that server must run \`${COMMAND_PREFIX}link accept ${code}\` there within 10 minutes.`,
            EmbedColors.Warning
        );
    }

    private async promptChannel(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        id: string,
        guildLink: GuildLink,
        fluxerChannel: NonNullable<
            Awaited<ReturnType<FluxerEntityResolver['fetchChannel']>>
        >
    ) {
        if (
            !(await this.requirePermission(
                message,
                PermissionFlagsBits.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;
        const channelName = (fluxerChannel as { name?: string }).name ?? id;
        this.pending.setPending(message.guildId, message.author.id, {
            type: 'channel',
            fluxerChannelId: id,
            channelName,
            guildLinkId: guildLink.id,
            discordChannelId: message.channelId,
        });
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Found Fluxer channel **#${channelName}**.\n` +
                            `Run \`${COMMAND_PREFIX}link confirm\` to link <#${message.channelId}> to it.`
                    )
                    .setColor(EmbedColors.Warning)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async reportMissing(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        id: string,
        guildLink: GuildLink | null
    ) {
        // 3. Nothing found
        const hint = guildLink
            ? ''
            : ` (Link a Fluxer guild first with \`${COMMAND_PREFIX}link <fluxer-guild-id>\`)`;
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `Could not find a Fluxer guild or channel with ID \`${id}\`.${hint}`
                    )
                    .setColor(EmbedColors.Error)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }
}

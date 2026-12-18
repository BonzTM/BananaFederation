import { fluxerWebBase } from '../../../../core/platforms/generateBotInvite';
import { Client, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { LinkService } from '../../LinkService';
import DiscordCommandHandler, {
    DiscordCommandHandlerMessage,
} from '../../../../core/commands/DiscordCommandHandler';
import FluxerEntityResolver from '../../../../core/platforms/entityResolver/FluxerEntityResolver';
import logger from '../../../../core/logger/logger';
import { EmbedColors } from '../../../../core/commands/embeds';
import { DISCORD_OWNER_ID } from '../../../../core/config/env';
import type { GuildLink } from '../../db/entities/GuildLink';
import {
    channelLine,
    listReport,
    sendList,
    reportLookahead,
    truncatedList,
} from '../listReport';

type Footer = ReturnType<ListDiscordCommandHandler['footer']>;

function notice(description: string, color: number, footer: Footer) {
    return {
        embeds: [
            new EmbedBuilder()
                .setDescription(description)
                .setColor(color)
                .setFooter(footer)
                .setTimestamp(),
        ],
    };
}

function buildEmbeds(title: string, lines: string[]) {
    return listReport(title, lines).map((page) =>
        new EmbedBuilder()
            .setTitle(page.title)
            .setDescription(page.description)
            .setColor(EmbedColors.Info)
    );
}

export default class ListDiscordCommandHandler extends DiscordCommandHandler {
    constructor(
        client: Client,
        private readonly linkService: LinkService,
        private readonly fluxerEntityResolver: FluxerEntityResolver
    ) {
        super(client);
    }

    private async buildChannelLines(
        channelLinks: {
            fluxerChannelId: string;
            discordChannelId: string;
            linkId: string;
        }[],
        fluxerGuildId: string,
        showLinkId = false
    ): Promise<string[]> {
        return Promise.all(
            channelLinks.map(async (link) => {
                const fluxerChannel = await this.fluxerEntityResolver
                    .fetchChannel(fluxerGuildId, link.fluxerChannelId)
                    .catch(() => null);
                const fluxerName =
                    (fluxerChannel as { name?: string } | null)?.name ??
                    link.fluxerChannelId;
                const fluxerUrl = `${fluxerWebBase}/channels/${fluxerGuildId}/${link.fluxerChannelId}`;
                return channelLine(
                    link.discordChannelId,
                    link.fluxerChannelId,
                    fluxerName,
                    fluxerUrl,
                    link.linkId,
                    showLinkId
                );
            })
        );
    }

    public async handleCommand(
        message: DiscordCommandHandlerMessage,
        _command: string,
        ...args: string[]
    ): Promise<void> {
        const footer = this.footer(message);

        if (args[0]?.toLowerCase() === 'all') {
            if (!DISCORD_OWNER_ID || message.author.id !== DISCORD_OWNER_ID) {
                logger.warn(
                    `[list all] Non-owner attempted list all: user=${message.author.username} (${message.author.id}), guildId=${message.guildId ?? 'DM'}, channelId=${message.channelId}, content="${message.content}"`
                );
                await message.reply(
                    notice(
                        'You do not have permission to use this command.',
                        EmbedColors.Error,
                        footer
                    )
                );
                return;
            }
            await this.listAll(message, footer);
            return;
        }
        if (args[0] && /^\d{17,20}$/.test(args[0])) {
            const serverId = args[0];
            if (!DISCORD_OWNER_ID || message.author.id !== DISCORD_OWNER_ID) {
                logger.warn(
                    `[list] Non-owner attempted server ID lookup: user=${message.author.username} (${message.author.id}), serverId=${serverId}, guildId=${message.guildId ?? 'DM'}, channelId=${message.channelId}, content="${message.content}"`
                );
                // Fall through to normal list behaviour
            } else {
                await this.listServer(message, footer, serverId);
                return;
            }
        }
        await this.listCurrent(message, footer);
    }

    private async guildReport(guildLink: GuildLink) {
        const [channelLinks, fluxerGuild, discordGuild] = await Promise.all([
            this.linkService.getChannelLinksForDiscordGuild(
                guildLink.discordGuildId
            ),
            this.fluxerEntityResolver
                .fetchGuild(guildLink.fluxerGuildId)
                .catch(() => null),
            this.getClient()
                .guilds.fetch(guildLink.discordGuildId)
                .catch(() => null),
        ]);

        const fluxerGuildName =
            (fluxerGuild as { name?: string } | null)?.name ??
            guildLink.fluxerGuildId;
        const discordGuildName =
            (discordGuild as { name?: string } | null)?.name ??
            guildLink.discordGuildId;
        const title = `Discord: ${discordGuildName} (${guildLink.discordGuildId}) | Fluxer: ${fluxerGuildName} (${guildLink.fluxerGuildId})`;

        const empty = channelLinks.length === 0;
        const lines = empty
            ? []
            : await this.buildChannelLines(
                  channelLinks,
                  guildLink.fluxerGuildId,
                  true
              );
        return { embeds: buildEmbeds(title, lines) };
    }

    private async sendReport(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        embeds: EmbedBuilder[],
        all: boolean
    ) {
        embeds[embeds.length - 1].setFooter(footer).setTimestamp();
        if (!message.inGuild()) {
            await sendList(
                embeds,
                (payload) => message.reply(payload),
                () =>
                    notice(truncatedList, EmbedColors.Warning, footer).embeds[0]
            );
            return;
        }
        try {
            const dm = await message.author.createDM();
            await sendList(
                embeds,
                (payload) => dm.send(payload),
                () =>
                    notice(truncatedList, EmbedColors.Warning, footer).embeds[0]
            );
        } catch {
            await message.reply(
                notice(
                    'Could not send DM — ensure your DMs are open.',
                    EmbedColors.Error,
                    footer
                )
            );

            if (all) {
                logger.error(
                    'Failed to DM %list all output to Discord user:',
                    message.author.id
                );
            }
        }
    }

    private async listAll(
        message: DiscordCommandHandlerMessage,
        footer: Footer
    ) {
        try {
            const guildLinks = await this.linkService.getAllGuildLinks();

            if (guildLinks.length === 0) {
                await message.reply(
                    notice(
                        'No guild bridges configured.',
                        EmbedColors.Warning,
                        footer
                    )
                );
                return;
            }

            const embeds: EmbedBuilder[] = [];

            for (const guildLink of guildLinks.slice(0, reportLookahead)) {
                const report = await this.guildReport(guildLink);
                embeds.push(
                    ...report.embeds.slice(0, reportLookahead - embeds.length)
                );
                if (embeds.length === reportLookahead) break;
            }
            await this.sendReport(message, footer, embeds, true);
        } catch (err: unknown) {
            await message.reply(
                notice(
                    `Failed to list all links: ${(err as Error).message}`,
                    EmbedColors.Error,
                    footer
                )
            );
            logger.error('Error listing all links:', err);
        }
    }

    private async listServer(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        serverId: string
    ) {
        try {
            let guildLink =
                await this.linkService.getGuildLinkForDiscordGuild(serverId);
            if (!guildLink) {
                guildLink =
                    await this.linkService.getGuildLinkForFluxerGuild(serverId);
            }

            if (!guildLink) {
                await message.reply(
                    notice(
                        `No guild bridge found for server ID \`${serverId}\`.`,
                        EmbedColors.Warning,
                        footer
                    )
                );
                return;
            }
            const { embeds } = await this.guildReport(guildLink);
            await this.sendReport(message, footer, embeds, false);
        } catch (err: unknown) {
            await message.reply(
                notice(
                    `Failed to list links for server \`${serverId}\`: ${(err as Error).message}`,
                    EmbedColors.Error,
                    footer
                )
            );
            logger.error('Error listing links by server ID:', err);
        }
    }

    private async listCurrent(
        message: DiscordCommandHandlerMessage,
        footer: Footer
    ) {
        if (!message.inGuild()) {
            await message.reply(
                notice(
                    'This command must be used in a server.',
                    EmbedColors.Error,
                    footer
                )
            );
            return;
        }

        if (
            !(await this.requirePermission(
                message,
                PermissionFlagsBits.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;

        try {
            const report = await this.currentReport(message, footer);
            await sendList(
                report.embeds,
                (payload) => message.reply(payload),
                () =>
                    notice(truncatedList, EmbedColors.Warning, footer).embeds[0]
            );
        } catch (err: unknown) {
            await message.reply(
                notice(
                    `Failed to list channel links: ${(err as Error).message}`,
                    EmbedColors.Error,
                    footer
                )
            );
            logger.error('Error listing channel links:', err);
        }
    }

    private async currentReport(
        message: DiscordCommandHandlerMessage,
        footer: Footer
    ) {
        const guildLink = await this.linkService.getGuildLinkForDiscordGuild(
            message.guildId!
        );

        if (!guildLink) {
            return notice(
                'No guild bridge found for this server.',
                EmbedColors.Warning,
                footer
            );
        }

        const channelLinks =
            await this.linkService.getChannelLinksForDiscordGuild(
                message.guildId!
            );

        if (channelLinks.length === 0) {
            return notice(
                'No channel links found for this server.',
                EmbedColors.Warning,
                footer
            );
        }

        const lines = await this.buildChannelLines(
            channelLinks,
            guildLink.fluxerGuildId
        );

        const embeds = buildEmbeds('Discord ↔ Fluxer | Linked Channels', lines);
        embeds[embeds.length - 1].setFooter(footer).setTimestamp();

        return { embeds };
    }
}

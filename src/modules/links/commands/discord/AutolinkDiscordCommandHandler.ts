import {
    ChannelType,
    Client,
    EmbedBuilder,
    PermissionFlagsBits,
} from 'discord.js';
import { LinkService } from '../../LinkService';
import type { LinkWebhooks } from '../../linkWebhooks';
import FluxerEntityResolver from '../../../../core/platforms/entityResolver/FluxerEntityResolver';
import {
    matchChannels,
    ChannelInfo,
    type MatchProposal,
} from '../../channelMatcher';
import DiscordCommandHandler, {
    DiscordCommandHandlerMessage,
} from '../../../../core/commands/DiscordCommandHandler';
import { COMMAND_PREFIX } from '../../../../core/config/env';
import logger from '../../../../core/logger/logger';
import { EmbedColors } from '../../../../core/commands/embeds';
import {
    linkedIds,
    proposalPages,
    executeProposals,
    failurePages,
} from '../autolink';
import type { GuildLink } from '../../db/entities/GuildLink';

type Footer = ReturnType<AutolinkDiscordCommandHandler['footer']>;

export default class AutolinkDiscordCommandHandler extends DiscordCommandHandler {
    constructor(
        client: Client,
        private readonly linkService: LinkService,
        private readonly webhookService: LinkWebhooks,
        private readonly fluxerEntityResolver: FluxerEntityResolver
    ) {
        super(client);
    }

    public async handleCommand(
        message: DiscordCommandHandlerMessage,
        _command: string,
        ...args: string[]
    ): Promise<void> {
        if (
            !(await this.requirePermission(
                message,
                PermissionFlagsBits.ManageWebhooks,
                'Manage Webhooks'
            ))
        )
            return;

        const footer = this.footer(message);
        const doConfirm = args[0]?.toLowerCase() === 'confirm';

        const guildLink = await this.resolveGuildLink(message, footer);
        if (!guildLink) return;

        // Get already-linked channel IDs to skip them
        const existingLinks =
            await this.linkService.getChannelLinksForDiscordGuild(
                message.guildId!
            );
        const { linkedDiscordIds, linkedFluxerIds } = linkedIds(existingLinks);
        const discordTextChannels = await this.localChannels(
            message,
            linkedDiscordIds
        );
        const fluxerTextChannels = await this.remoteChannels(
            message,
            footer,
            guildLink,
            linkedFluxerIds
        );
        if (!fluxerTextChannels) return;
        return this.matchAndLink(
            message,
            footer,
            guildLink,
            doConfirm,
            discordTextChannels,
            fluxerTextChannels
        );
    }

    private async resolveGuildLink(
        message: DiscordCommandHandlerMessage,
        footer: Footer
    ) {
        let guildLink;
        try {
            guildLink = await this.linkService.getGuildLinkForDiscordGuild(
                message.guildId!
            );
            if (!guildLink)
                throw new Error('this guild is not linked to a Fluxer guild');
            return guildLink;
        } catch (error: unknown) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `Cannot run autolink: ${(error as Error).message}. Use \`${COMMAND_PREFIX}link <fluxer-guild-id>\` first.`
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
            return;
        }
    }

    private async localChannels(
        message: DiscordCommandHandlerMessage,
        linkedDiscordIds: Set<string>
    ) {
        // Fetch all Discord text channels in this guild
        const allDiscordChannels = await message.guild!.channels.fetch();
        const discordTextChannels: ChannelInfo[] = [];
        for (const [, ch] of allDiscordChannels) {
            if (
                ch &&
                ch.type === ChannelType.GuildText &&
                !linkedDiscordIds.has(ch.id)
            ) {
                discordTextChannels.push({ id: ch.id, name: ch.name });
            }
        }
        return discordTextChannels;
    }

    private async remoteChannels(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        guildLink: GuildLink,
        linkedFluxerIds: Set<string>
    ) {
        // Fetch all Fluxer text channels in the linked Fluxer guild
        const fluxerGuild = await this.fluxerEntityResolver.fetchGuild(
            guildLink.fluxerGuildId
        );
        if (!fluxerGuild) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            'Could not fetch the linked Fluxer guild.'
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
            return;
        }
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const allFluxerChannels: any[] = await (
            fluxerGuild as any
        ).fetchChannels();
        /* eslint-enable @typescript-eslint/no-explicit-any */
        const fluxerTextChannels: ChannelInfo[] = allFluxerChannels
            .filter((ch) => ch.isTextBased() && !linkedFluxerIds.has(ch.id))
            .map((ch) => ({ id: ch.id, name: ch.name as string }));
        return fluxerTextChannels;
    }

    private async matchAndLink(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        guildLink: GuildLink,
        doConfirm: boolean,
        discordTextChannels: ChannelInfo[],
        fluxerTextChannels: ChannelInfo[]
    ) {
        const proposals = matchChannels(
            discordTextChannels,
            fluxerTextChannels
        );

        if (proposals.length === 0) {
            return this.reportNoMatches(
                message,
                footer,
                discordTextChannels,
                fluxerTextChannels
            );
        }
        if (!doConfirm) {
            return this.preview(
                message,
                footer,
                proposals,
                discordTextChannels,
                fluxerTextChannels
            );
        }
        const { summaryLine, errors } = await executeProposals(
            this.webhookService,
            this.linkService,
            guildLink,
            proposals,
            logger
        );
        return this.reportResults(message, footer, summaryLine, errors);
    }

    private async reportNoMatches(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        discordTextChannels: ChannelInfo[],
        fluxerTextChannels: ChannelInfo[]
    ) {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setDescription(
                        `No confident channel name matches found among **${discordTextChannels.length}** unlinked Discord` +
                            ` and **${fluxerTextChannels.length}** unlinked Fluxer text channels.`
                    )
                    .setColor(EmbedColors.Warning)
                    .setFooter(footer)
                    .setTimestamp(),
            ],
        });
    }

    private async preview(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        proposals: MatchProposal[],
        discordTextChannels: ChannelInfo[],
        fluxerTextChannels: ChannelInfo[]
    ) {
        const pages = proposalPages(
            proposals,
            discordTextChannels,
            fluxerTextChannels,
            COMMAND_PREFIX
        );
        const embeds = pages.map((description, i) => {
            return new EmbedBuilder()
                .setTitle(i === 0 ? 'Auto-link Wizard' : null)
                .setDescription(description)
                .setColor(EmbedColors.Warning);
        });
        embeds[embeds.length - 1].setFooter(footer).setTimestamp();
        await message.reply({ embeds });
    }

    private async reportResults(
        message: DiscordCommandHandlerMessage,
        footer: Footer,
        summaryLine: string,
        errors: string[]
    ) {
        let embeds: EmbedBuilder[];
        if (errors.length === 0) {
            embeds = [
                new EmbedBuilder()
                    .setDescription(summaryLine)
                    .setColor(EmbedColors.Success),
            ];
        } else {
            embeds = failurePages(errors, summaryLine).map((description) => {
                return new EmbedBuilder()
                    .setDescription(description)
                    .setColor(EmbedColors.Warning);
            });
        }
        embeds[embeds.length - 1].setFooter(footer).setTimestamp();
        await message.reply({ embeds });
    }
}

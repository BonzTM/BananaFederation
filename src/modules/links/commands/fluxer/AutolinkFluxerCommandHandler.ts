import { ChannelType } from 'discord.js';
import {
    Client,
    EmbedBuilder,
    Message,
    PermissionsBitField,
} from '@fluxerjs/core';
import { LinkService } from '../../LinkService';
import type { LinkWebhooks } from '../../linkWebhooks';
import DiscordEntityResolver from '../../../../core/platforms/entityResolver/DiscordEntityResolver';
import {
    matchChannels,
    ChannelInfo,
    type MatchProposal,
} from '../../channelMatcher';
import FluxerCommandHandler from '../../../../core/commands/FluxerCommandHandler';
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

type Footer = ReturnType<AutolinkFluxerCommandHandler['footer']>;

export default class AutolinkFluxerCommandHandler extends FluxerCommandHandler {
    constructor(
        client: Client,
        private readonly linkService: LinkService,
        private readonly webhookService: LinkWebhooks,
        private readonly discordEntityResolver: DiscordEntityResolver
    ) {
        super(client);
    }

    public async handleCommand(
        message: Message,
        _command: string,
        ...args: string[]
    ): Promise<void> {
        if (
            !(await this.requirePermission(
                message,
                PermissionsBitField.Flags.ManageWebhooks,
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
            await this.linkService.getChannelLinksForFluxerGuild(
                message.guildId!
            );
        const { linkedDiscordIds, linkedFluxerIds } = linkedIds(existingLinks);
        const fluxerTextChannels = await this.localChannels(
            message,
            linkedFluxerIds
        );
        const discordTextChannels = await this.remoteChannels(
            message,
            footer,
            guildLink,
            linkedDiscordIds
        );
        if (!discordTextChannels) return;
        return this.matchAndLink(
            message,
            footer,
            guildLink,
            doConfirm,
            discordTextChannels,
            fluxerTextChannels
        );
    }

    private async resolveGuildLink(message: Message, footer: Footer) {
        let guildLink;
        try {
            guildLink = await this.linkService.getGuildLinkForFluxerGuild(
                message.guildId!
            );
            if (!guildLink)
                throw new Error('this guild is not linked to a Discord guild');
            return guildLink;
        } catch (error: unknown) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `Cannot run autolink: ${(error as Error).message}. Use \`${COMMAND_PREFIX}link <discord-guild-id>\` first.`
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
        message: Message,
        linkedFluxerIds: Set<string>
    ) {
        // Fetch all Fluxer text channels in this guild
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const fluxerGuild: any =
            message.guild ?? (await message.resolveGuild());
        const allFluxerChannels: any[] =
            (await fluxerGuild?.fetchChannels()) ?? [];
        const fluxerTextChannels: ChannelInfo[] = allFluxerChannels
            .filter(
                (ch: any) => ch.isTextBased() && !linkedFluxerIds.has(ch.id)
            )
            .map((ch: any) => ({ id: ch.id, name: ch.name as string }));
        /* eslint-enable @typescript-eslint/no-explicit-any */
        return fluxerTextChannels;
    }

    private async remoteChannels(
        message: Message,
        footer: Footer,
        guildLink: GuildLink,
        linkedDiscordIds: Set<string>
    ) {
        // Fetch all Discord text channels in the linked Discord guild
        const discordGuild = await this.discordEntityResolver.fetchGuild(
            guildLink.discordGuildId
        );
        if (!discordGuild) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            'Could not fetch the linked Discord guild.'
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter(footer)
                        .setTimestamp(),
                ],
            });
            return;
        }
        const allDiscordChannels = await discordGuild.channels.fetch();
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

    private async matchAndLink(
        message: Message,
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
        message: Message,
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
        message: Message,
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
        message: Message,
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

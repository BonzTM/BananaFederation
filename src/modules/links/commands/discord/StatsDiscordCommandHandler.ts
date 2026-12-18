import logger from '../../../../core/logger/logger';
import { Client, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import DiscordCommandHandler, {
    DiscordCommandHandlerMessage,
} from '../../../../core/commands/DiscordCommandHandler';
import { collectStats, reportLinks, statsFields } from '../statsReport';
import StatsService from '../../stats/StatsService';
import { EmbedColors } from '../../../../core/commands/embeds';
import {
    DISCORD_APP_ID,
    FLUXER_APP_ID,
    GIT_COMMIT,
    REPO_URL,
} from '../../../../core/config/env';
import {
    generateDiscordBotInviteLink,
    generateFluxerBotInviteLink,
} from '../../../../core/platforms/generateBotInvite';
import { DbStatsService } from '../../DbStatsService';

export default class StatsDiscordCommandHandler extends DiscordCommandHandler {
    constructor(
        client: Client,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        private discordStatsService: StatsService<any>,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        private fluxerStatsService: StatsService<any>,
        private dbStatsService: DbStatsService
    ) {
        super(client);
    }

    public async handleCommand(
        message: DiscordCommandHandlerMessage
    ): Promise<void> {
        const hasPerms = await this.requirePermission(
            message,
            PermissionFlagsBits.ManageWebhooks,
            'Manage Webhooks'
        );
        if (!hasPerms) return;

        const stats = await collectStats(
            this.discordStatsService,
            this.fluxerStatsService
        );
        let dbStats;
        try {
            dbStats = await this.dbStatsService.getStats();
        } catch (error) {
            logger.error('Statistics query failed:', error);
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            'Could not load statistics. Try again later.'
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter(this.footer(message))
                        .setTimestamp(),
                ],
            });
            return;
        }

        const links = reportLinks(
            FLUXER_APP_ID,
            DISCORD_APP_ID,
            GIT_COMMIT,
            REPO_URL,
            generateFluxerBotInviteLink,
            generateDiscordBotInviteLink
        );

        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setTitle('BananaFederation Stats')
                    .addFields(...statsFields(stats, dbStats, links))
                    .setColor(EmbedColors.Info)
                    .setFooter(this.footer(message))
                    .setTimestamp(),
            ],
        });
    }
}

import logger from '../../../../core/logger/logger';
import { Client, EmbedBuilder, Message, PermissionFlags } from '@fluxerjs/core';
import FluxerCommandHandler from '../../../../core/commands/FluxerCommandHandler';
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

export default class StatsFluxerCommandHandler extends FluxerCommandHandler {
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

    public async handleCommand(message: Message): Promise<void> {
        const hasPerms = await this.requirePermission(
            message,
            PermissionFlags.ManageWebhooks,
            'Manage Webhooks'
        );
        if (!hasPerms) return;

        const stats = await collectStats(
            this.discordStatsService,
            this.fluxerStatsService
        );

        const links = reportLinks(
            FLUXER_APP_ID,
            DISCORD_APP_ID,
            GIT_COMMIT,
            REPO_URL,
            generateFluxerBotInviteLink,
            generateDiscordBotInviteLink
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

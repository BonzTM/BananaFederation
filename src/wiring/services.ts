import { GuildRequests } from '../modules/links/commands/guildRequests';
import { deleteCandidates } from '../modules/relay/catchUp/store';
import sequelize from '../core/db/sequelize';
import type { FidelityRef } from '../modules/relay';
import { CachedChannelLinkRepository } from '../modules/links';
import { CachedGuildLinkRepository } from '../modules/links';
import { CachedMessageLinkRepository } from '../modules/links';
import { SequelizeChannelLinkRepository } from '../modules/links/db/sequelizerepos/SequelizeChannelLinkRepository';
import { SequelizeGuildLinkRepository } from '../modules/links/db/sequelizerepos/SequelizeGuildLinkRepository';
import { SequelizeMessageLinkRepository } from '../modules/links/db/sequelizerepos/SequelizeMessageLinkRepository';
import { DbStatsService } from '../modules/links';
import FluxerEntityResolver from '../core/platforms/entityResolver/FluxerEntityResolver';
import DiscordEntityResolver from '../core/platforms/entityResolver/DiscordEntityResolver';
import HealthCheckService from '../core/health/HealthCheckService';
import MetricsService from '../core/health/MetricsService';
import MessageQueueService from '../modules/relay/MessageQueueService';
import { LinkService } from '../modules/links';
import { WebhookService } from '../modules/relay/WebhookService';
import {
    DISABLE_MESSAGE_QUEUE,
    DISCORD_HEALTH_URL,
    FLUXER_HEALTH_URL,
    METRICS_PORT,
    MODULES,
    QUEUE_TTL_MS,
} from '../core/config/env';
import { VoiceTracker } from '../modules/afk-mover';
import logger from '../core/logger/logger';
import { DiscordStatsService } from '../modules/links';
import { FluxerStatsService } from '../modules/links';
// relay catch-up after downtime (src/modules/relay/catchUp).
import { configureCatchUp } from '../modules/relay/catchUp/runtime';

function createHealthServices() {
    const metricsService = new MetricsService(METRICS_PORT);
    metricsService.queueEnabled.set(Number(!DISABLE_MESSAGE_QUEUE));
    const queueService = DISABLE_MESSAGE_QUEUE
        ? undefined
        : new MessageQueueService(QUEUE_TTL_MS, metricsService);
    if (DISABLE_MESSAGE_QUEUE) logger.info('Message queue is disabled');

    const healthCheckService = new HealthCheckService(
        DISCORD_HEALTH_URL || null,
        FLUXER_HEALTH_URL || null,
        logger
    );
    healthCheckService.setMetricsService(metricsService);
    return { metricsService, queueService, healthCheckService };
}

function createLinks() {
    const guildLinkRepo = new SequelizeGuildLinkRepository();
    const channelLinkRepo = new SequelizeChannelLinkRepository();
    const messageLinkRepo = new SequelizeMessageLinkRepository();

    const cachedGuildLinkRepo = new CachedGuildLinkRepository(guildLinkRepo, 0);
    const cachedMessageLinkRepo = new CachedMessageLinkRepository(
        messageLinkRepo,
        15_000
    );

    const cachedChannelLinkRepo = new CachedChannelLinkRepository(
        channelLinkRepo,
        0,
        cachedMessageLinkRepo
    );

    const linkService = new LinkService(
        cachedGuildLinkRepo,
        cachedChannelLinkRepo,
        cachedMessageLinkRepo,
        sequelize
    );
    return { linkService, cachedChannelLinkRepo, cachedMessageLinkRepo };
}

export function createServices() {
    const fidelityRef: FidelityRef = { current: null };
    const { metricsService, queueService, healthCheckService } =
        createHealthServices();
    const { linkService, cachedChannelLinkRepo, cachedMessageLinkRepo } =
        createLinks();
    // reads BF_RELAY_CATCH_UP* and notes the start time, before
    // either client can relay a live message.
    const catchUp = configureCatchUp(linkService, metricsService);
    const webhookService = new WebhookService();
    const discordEntityResolver = new DiscordEntityResolver();
    const fluxerEntityResolver = new FluxerEntityResolver();
    const discordStatsService = new DiscordStatsService();
    const fluxerStatsService = new FluxerStatsService();
    const dbStatsService = new DbStatsService(
        cachedChannelLinkRepo,
        cachedMessageLinkRepo
    );
    return {
        guildRequests: new GuildRequests(Date.now),
        deleteCandidates: deleteCandidates.bind(null, sequelize),
        linkService,
        webhookService,
        healthCheckService,
        discordEntityResolver,
        fluxerEntityResolver,
        metricsService,
        queueService,
        discordStatsService,
        fluxerStatsService,
        dbStatsService,
        catchUp,
        fidelityRef,
        // filled from login on, before the add-ons start.
        voiceTracker: MODULES.afkMover ? new VoiceTracker(Date.now) : undefined,
    };
}

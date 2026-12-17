import { StorageError } from './core/util/storage';
import { checkArchiveStorage } from './archive/paths';
import { CachedChannelLinkRepository } from './db/cachedrepos/CachedChannelLinkRepository';
import { CachedGuildLinkRepository } from './db/cachedrepos/CachedGuildLinkRepository';
import { CachedMessageLinkRepository } from './db/cachedrepos/CachedMessageLinkRepository';
import { initDatabase } from './core/db/migrator';
import { SequelizeChannelLinkRepository } from './db/sequelizerepos/SequelizeChannelLinkRepository';
import { SequelizeGuildLinkRepository } from './db/sequelizerepos/SequelizeGuildLinkRepository';
import { SequelizeMessageLinkRepository } from './db/sequelizerepos/SequelizeMessageLinkRepository';
import startDiscordClient from './discord';
import type { Client as FluxerClient } from '@fluxerjs/core';
import startFluxerClient from './fluxer';
import { DbStatsService } from './services/DbStatsService';
import FluxerEntityResolver from './core/platforms/entityResolver/FluxerEntityResolver';
import DiscordEntityResolver from './core/platforms/entityResolver/DiscordEntityResolver';
import HealthCheckService from './core/health/HealthCheckService';
import MetricsService from './core/health/MetricsService';
import MessageQueueService from './services/MessageQueueService';
import { LinkService } from './services/LinkService';
import { WebhookService } from './services/WebhookService';
import {
    DISCORD_APP_ID,
    DISABLE_MESSAGE_QUEUE,
    DISCORD_HEALTH_URL,
    ENABLE_WEB_DASHBOARD,
    FLUXER_APP_ID,
    FLUXER_HEALTH_URL,
    GIT_COMMIT,
    METRICS_PORT,
    QUEUE_TTL_MS,
    REPO_URL,
    WEB_PORT,
} from './core/config/env';
import { createWebApp } from './web/app';
import {
    generateDiscordBotInviteLink,
    generateFluxerBotInviteLink,
} from './core/platforms/generateBotInvite';
import logger from './core/logger/logger';
// the add-on bootstrap (src/addons/runtime.ts).
import { configureAddons, monitorRelay } from './addons/runtime';
import DiscordStatsService from './services/statsService/DiscordStatsService';
import FluxerStatsService from './services/statsService/FluxerStatsService';
// relay catch-up after downtime (src/relay-extras/catchUp).
import { configureCatchUp } from './relay-extras/catchUp/runtime';

process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection:', reason);
});

const main = async () => {
    // fail startup on bad add-on settings, before anything runs.
    const bootstrap = configureAddons();

    if (bootstrap.config.archive && bootstrap.config.archiveDir)
        await checkArchiveStorage(bootstrap.config.archiveDir);

    await initDatabase();
    // add-on tables, only when add-ons are on.
    await bootstrap.initDatabase();

    logger.debug(`GIT_COMMIT: ${GIT_COMMIT ?? 'unset — stats will show N/A'}`);
    logger.debug(
        `REPO_URL: ${REPO_URL ?? 'unset — build link will be hash only'}`
    );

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

    const guildLinkRepo = new SequelizeGuildLinkRepository();
    const channelLinkRepo = new SequelizeChannelLinkRepository();
    const messageLinkRepo = new SequelizeMessageLinkRepository();

    const cachedGuildLinkRepo = new CachedGuildLinkRepository(guildLinkRepo, 0);
    const cachedChannelLinkRepo = new CachedChannelLinkRepository(
        channelLinkRepo,
        0
    );
    const cachedMessageLinkRepo = new CachedMessageLinkRepository(
        messageLinkRepo,
        15_000
    );

    const linkService = new LinkService(
        cachedGuildLinkRepo,
        cachedChannelLinkRepo,
        cachedMessageLinkRepo
    );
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

    const FLUXER_DOWN_THRESHOLD = 5; // 5 × 30s = 2.5 min before restart
    const FLUXER_MAX_RESTARTS = 3; // restart up to N times, then long backoff
    const FLUXER_BACKOFF_MS = 20 * 60_000; // 20 min wait after exhausting restarts

    const fluxerArgs = {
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
        // live copies wait behind a channel's catch-up.
        catchUp: catchUp.hooks,
    };

    const fluxerClientRef: { current: FluxerClient | null } = { current: null };
    let fluxerRestartAttempts = 0;
    let fluxerRestartState: 'idle' | 'restarting' | 'backoff' = 'idle';

    const doFluxerRestart = async () => {
        fluxerRestartState = 'restarting';
        fluxerRestartAttempts++;
        logger.warn(
            `[Fluxer] Restarting client (attempt #${fluxerRestartAttempts})...`
        );
        healthCheckService.resetFluxerDownCount();
        try {
            await fluxerClientRef.current?.destroy();
            fluxerClientRef.current = null;
        } catch {
            logger.error(
                '[Fluxer] Cannot confirm shutdown. Deferring restart.'
            );
            enterFluxerBackoff();
            return;
        }
        await new Promise((r) => setTimeout(r, 3_000));
        try {
            fluxerClientRef.current = await startFluxerClient(fluxerArgs);
            logger.info(
                `[Fluxer] Client restarted successfully (attempt #${fluxerRestartAttempts})`
            );
            fluxerRestartState = 'idle';
        } catch (err) {
            logger.error(
                `[Fluxer] Restart #${fluxerRestartAttempts} failed:`,
                err
            );
            enterFluxerBackoff();
        }
    };

    const enterFluxerBackoff = () => {
        fluxerRestartState = 'backoff';
        healthCheckService.resetFluxerDownCount();
        logger.warn(
            `[Fluxer] Entering ${FLUXER_BACKOFF_MS / 60_000}-minute backoff before next restart`
        );
        setTimeout(() => {
            fluxerRestartState = 'idle';
            doFluxerRestart().catch((err) =>
                logger.error('[Fluxer] Restart after backoff failed:', err)
            );
        }, FLUXER_BACKOFF_MS);
    };

    healthCheckService.setOnDiscordRecovered(() => {
        queueService
            ?.drain(webhookService, linkService, 'fluxer_to_discord')
            .catch(() =>
                logger.error('Queue drain on Discord recovery failed')
            );
    });
    healthCheckService.setOnFluxerRecovered(() => {
        fluxerRestartAttempts = 0;
        queueService
            ?.drain(webhookService, linkService, 'discord_to_fluxer')
            .catch(() => logger.error('Queue drain on Fluxer recovery failed'));
    });
    healthCheckService.setOnFluxerDown((count) => {
        if (fluxerRestartState !== 'idle') return;
        if (count < FLUXER_DOWN_THRESHOLD) return;
        if (fluxerRestartAttempts >= FLUXER_MAX_RESTARTS) {
            enterFluxerBackoff();
            return;
        }
        doFluxerRestart().catch((err) =>
            logger.error('[Fluxer] Restart error:', err)
        );
    });

    const perms = '536947712';
    const discordBotInviteLink = generateDiscordBotInviteLink(
        DISCORD_APP_ID,
        perms
    );
    logger.info(`Discord Bot Invite Link: ${discordBotInviteLink}`);
    const fluxerBotInviteLink = generateFluxerBotInviteLink(
        FLUXER_APP_ID,
        perms
    );
    logger.info(`Fluxer Bot Invite Link: ${fluxerBotInviteLink}`);

    const connectFluxer = async () => {
        try {
            fluxerClientRef.current = await startFluxerClient(fluxerArgs);
        } catch (err) {
            logger.error('[Fluxer] Initial connection failed:', err);
            enterFluxerBackoff();
        }
    };

    const [discordClient] = await Promise.all([
        startDiscordClient({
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
            // add-on intents, partials and commands.
            extend: bootstrap.discordExtension(linkService),
            // live copies wait behind a channel's catch-up.
            catchUp: catchUp.hooks,
        }),
        connectFluxer(),
    ]);

    // add-ons start after both clients and stop on shutdown.
    const addons = await bootstrap.start({
        discordClient,
        fluxerClientRef,
        linkService,
        webhookService,
        discordEntityResolver,
        fluxerEntityResolver,
    });

    monitorRelay(
        metricsService.health,
        healthCheckService,
        bootstrap.config.enabled,
        addons,
        () => fluxerClientRef.current !== null
    );
    logger.info(
        'Startup complete. Gateway and database readiness are reported on /readyz.'
    );

    // after the add-ons, so caught-up copies get the same message
    // fidelity as live ones. Runs in the background and never rejects.
    void catchUp.start({ discordClient, fluxerClientRef });

    if (ENABLE_WEB_DASHBOARD) {
        const webApp = await createWebApp({
            linkService,
            webhookService,
            discordClient,
            fluxerClientRef,
            discordStatsService,
            fluxerStatsService,
            dbStatsService,
        });
        webApp.listen(WEB_PORT, () => {
            logger.info(`Web dashboard listening on port ${WEB_PORT}`);
        });
    }
};

main().catch((err) => {
    if (err instanceof StorageError) console.error(err.message);
    else logger.error('Fatal error during startup:', err);
    process.exit(1);
});

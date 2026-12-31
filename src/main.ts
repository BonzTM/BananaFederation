import { RELAY_PERMISSIONS } from './core/platforms/permissions';
import { createVoiceListener } from './modules/afk-mover';
import { StorageError } from './core/util/storage';
import { checkArchiveStorage } from './modules/archive';
import { initDatabase } from './core/db/migrator';
import startDiscordClient from './wiring/discordEvents';
import type { Client as FluxerClient } from '@fluxerjs/core';
import startFluxerClient from './wiring/fluxerEvents';
import { createServices } from './wiring/services';
import { FluxerSupervisor } from './core/platforms/fluxerSupervisor';
import {
    DISCORD_APP_ID,
    ENABLE_WEB_DASHBOARD,
    FLUXER_APP_ID,
    GIT_COMMIT,
    REPO_URL,
    WEB_PORT,
} from './core/config/env';
import { createWebApp } from './modules/web';
import {
    generateDiscordBotInviteLink,
    generateFluxerBotInviteLink,
} from './core/platforms/generateBotInvite';
import logger from './core/logger/logger';
// the add-on bootstrap (src/wiring/moduleRuntime.ts).
import { configureModules, monitorRelay } from './wiring/moduleRuntime';

process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection:', reason);
});

type Services = ReturnType<typeof createServices>;
type Bootstrap = ReturnType<typeof configureModules>;
type Clients = {
    discordClient: Awaited<ReturnType<typeof startDiscordClient>>;
    fluxerClientRef: { current: FluxerClient | null };
};

function fluxerArguments(services: Services) {
    return {
        ...services,
        // live copies wait behind a channel's catch-up.
        catchUp: services.catchUp.hooks,
    };
}

function superviseFluxer(services: Services, stopping: () => boolean) {
    const { healthCheckService, queueService, webhookService, linkService } =
        services;
    const fluxerArgs = {
        ...fluxerArguments(services),
        // one listener for every client the supervisor starts.
        followVoice: services.voiceTracker
            ? createVoiceListener(services.voiceTracker)
            : undefined,
    };
    const supervisor = new FluxerSupervisor(
        healthCheckService,
        () => startFluxerClient(fluxerArgs),
        (client) => client?.destroy(),
        setTimeout,
        stopping
    );
    healthCheckService.setOnDiscordRecovered(() => {
        queueService
            ?.drain(webhookService, linkService, 'fluxer_to_discord')
            .catch(() =>
                logger.error('Queue drain on Discord recovery failed')
            );
    });
    healthCheckService.setOnFluxerRecovered(() => {
        supervisor.resetAttempts();
        queueService
            ?.drain(webhookService, linkService, 'discord_to_fluxer')
            .catch(() => logger.error('Queue drain on Fluxer recovery failed'));
    });
    supervisor.watch();
    return supervisor;
}

function logInvites() {
    const perms = RELAY_PERMISSIONS;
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
}

function connectClients(
    bootstrap: Bootstrap,
    services: Services,
    connectFluxer: FluxerSupervisor['connectFluxer']
) {
    return Promise.all([
        startDiscordClient({
            ...fluxerArguments(services),
            // add-on intents, partials and commands.
            extend: bootstrap.discordExtension(services.linkService),
        }),
        connectFluxer(),
    ]);
}

async function startDashboard(
    { discordClient, fluxerClientRef }: Clients,
    {
        linkService,
        webhookService,
        discordStatsService,
        fluxerStatsService,
        dbStatsService,
    }: Services
) {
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
}

function logBuild() {
    logger.debug(`GIT_COMMIT: ${GIT_COMMIT ?? 'unset — stats will show N/A'}`);
    logger.debug(
        `REPO_URL: ${REPO_URL ?? 'unset — build link will be hash only'}`
    );
}

const main = async () => {
    // fail startup on bad add-on settings, before anything runs.
    const bootstrap = configureModules();

    if (bootstrap.config.archive && bootstrap.config.archiveDir)
        await checkArchiveStorage(bootstrap.config.archiveDir);

    await initDatabase();
    // add-on tables, only when add-ons are on.
    await bootstrap.initDatabase();

    logBuild();
    const services = createServices();
    let stopping = () => false;
    const { fluxerClientRef, connectFluxer } = superviseFluxer(services, () =>
        stopping()
    );
    logInvites();
    const [discordClient] = await connectClients(
        bootstrap,
        services,
        connectFluxer
    );
    // add-ons start after both clients and stop on shutdown.
    const addons = await bootstrap.start({
        discordClient,
        fluxerClientRef,
        fidelityRef: services.fidelityRef,
        linkService: services.linkService,
        webhookService: services.webhookService,
        discordEntityResolver: services.discordEntityResolver,
        fluxerEntityResolver: services.fluxerEntityResolver,
        voiceTracker: services.voiceTracker,
        countAfkMove: (outcome) =>
            services.metricsService.countAfkMove(outcome),
    });

    if (addons) stopping = addons.stopping;

    monitorRelay(
        services.metricsService.health,
        services.healthCheckService,
        bootstrap.config.enabled,
        addons,
        () => fluxerClientRef.current !== null
    );
    logger.info(
        'Startup complete. Gateway and database readiness are reported on /readyz.'
    );

    // after the add-ons, so caught-up copies get the same message
    // fidelity as live ones. Runs in the background and never rejects.
    void services.catchUp.start({ discordClient, fluxerClientRef });

    await startDashboard({ discordClient, fluxerClientRef }, services);
};

main().catch((err) => {
    if (err instanceof StorageError) console.error(err.message);
    else logger.error('Fatal error during startup:', err);
    process.exit(1);
});

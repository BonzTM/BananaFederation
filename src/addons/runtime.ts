import {
    databaseAvailable,
    type RelayHealth,
} from '../core/health/RelayHealth';
import type HealthCheckService from '../core/health/HealthCheckService';
import { recoveryCounts } from '../core/health/recoveryCounts';
import { addonDatabaseState } from './state';
import type { AddonsHandle } from './index';
import sequelize from '../core/db/sequelize';
import { RelayBridge } from '../guild-sync/relayBridge';
import { COMMAND_PREFIX, DISCORD_OWNER_ID } from '../core/config/env';
import logger from '../core/logger/logger';
import { createAddonBootstrap, type AddonBootstrap } from './bootstrap';
import { addonDiscordCommands } from './commands';
import { addonFactories, initAddonDatabase, startAddons } from './index';

/**
 * The add-on entry point for src/index.ts. It loads the relay's
 * env, database, logger and command classes, so it stays apart from
 * './index', which tests load without BananaFederation's environment.
 *
 * Reads the add-on settings and throws on a bad one. Call it first.
 */
export function configureAddons(): AddonBootstrap {
    return createAddonBootstrap({
        env: process.env,
        sequelize,
        logger,
        commandPrefix: COMMAND_PREFIX,
        discordOwnerId: DISCORD_OWNER_ID,
        runtime: {
            initAddonDatabase,
            addonDiscordCommands,
            createBridge: (services) =>
                new RelayBridge({
                    ...services,
                    warn: (detail) => logger.warn(detail),
                }),
            addonFactories,
            startAddons,
        },
        processHooks: process,
    });
}

// Reuse the existing 30-second cadence. A stalled push must never queue
// additional API requests or suppress local database samples.
export function monitorRelay(
    health: RelayHealth,
    checks: HealthCheckService,
    enabled: boolean,
    addons: AddonsHandle | null,
    connected: () => boolean
) {
    const warn = () => logger.warn('Health sampling failed');
    void health
        .start({
            gateways: () => {
                const state = checks.gateways(Date.now());
                return { ...state, fluxer: state.fluxer && connected() };
            },
            database: () => databaseAvailable(sequelize),
            addons: enabled
                ? {
                      migrated: addonDatabaseState() === 'ready',
                      stopping: () => addons?.stopping() ?? false,
                      degraded: () => addons?.degraded() ?? true,
                      read: () => recoveryCounts(sequelize),
                  }
                : undefined,
        })
        .catch(warn);
    const timer = setInterval(() => {
        if (addons?.stopping()) {
            clearInterval(timer);
            return;
        }
        void health.sample().catch(warn);
        void checks.pushFluxerHealthStatus();
    }, 30000);
    timer.unref();
}

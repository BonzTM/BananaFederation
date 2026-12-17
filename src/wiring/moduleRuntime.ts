import {
    databaseAvailable,
    type RelayHealth,
} from '../core/health/RelayHealth';
import type HealthCheckService from '../core/health/HealthCheckService';
import { recoveryCounts } from '../core/health/recoveryCounts';
import { moduleDatabaseState } from '../core/modules/state';
import type { ModulesHandle } from '../core/modules/start';
import sequelize from '../core/db/sequelize';
import { RelayPayloads } from './relayPayloads';
import { RelayChannelLinker } from './channelLinker';
import { RelayThreadPorts } from './threadPorts';
import { RelayHistoryPorts } from './historyPorts';
import { RelayIdentityPorts } from './identityPorts';
import { RelayLookups } from './relayLookups';
import {
    COMMAND_PREFIX,
    DISCORD_OWNER_ID,
    MODULES,
    CATCH_UP,
} from '../core/config/env';
import logger from '../core/logger/logger';
import { createModuleBootstrap, type ModuleBootstrap } from './bootstrap';
import { moduleDiscordCommands } from './commands';
import { initModuleDatabase, startModules } from '../core/modules/start';
import { moduleRegistrations } from './modules';

/**
 * The add-on entry point for src/main.ts. It loads the relay's
 * env, database, logger and command classes, so it stays apart from
 * './modules' and '../core/modules/start', which tests load without BananaFederation's environment.
 *
 * Uses the same startup settings as relay recovery.
 */
export function configureModules(): ModuleBootstrap {
    return createModuleBootstrap({
        modules: MODULES,
        catchUp: CATCH_UP,
        sequelize,
        logger,
        commandPrefix: COMMAND_PREFIX,
        discordOwnerId: DISCORD_OWNER_ID,
        runtime: {
            initModuleDatabase,
            moduleDiscordCommands,
            createBridge: (services) => {
                const shared = new RelayPayloads({
                    ...services,
                    commandPrefix: COMMAND_PREFIX,
                    warn: (detail) => logger.warn(detail),
                });
                return {
                    links: new RelayChannelLinker(shared.up),
                    threadPorts: new RelayThreadPorts(shared),
                    historyPorts: new RelayHistoryPorts(shared),
                    identityPorts: new RelayIdentityPorts(shared),
                    fidelityRef: services.fidelityRef,
                    relayLookups: new RelayLookups(shared.up),
                };
            },
            moduleRegistrations,
            startModules,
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
    addons: ModulesHandle | null,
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
                      migrated: moduleDatabaseState() === 'ready',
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

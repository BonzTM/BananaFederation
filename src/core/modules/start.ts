import type { Sequelize } from 'sequelize';
import { type ModulesConfig } from '../config/modules';
import {
    initModuleDatabase as migrateAddonDatabase,
    type ModuleDatabaseState,
} from '../db/moduleMigrator';
import { ModuleHost, selectAddons, type ModuleFactories } from './host';
import { IsolationBoundary, type ModuleLogger } from './isolation';
import { ModeController } from './mode';
import { moduleDatabaseState, recordModuleDatabaseState } from './state';

/**
 * Prepares the add-on tables and records whether they are ready
 * (state.ts): after a failed migration the add-ons stay off and the relay
 * runs.
 */
export async function initModuleDatabase(
    config: ModulesConfig,
    sequelize: Sequelize,
    logger: ModuleLogger
): Promise<ModuleDatabaseState> {
    const state = await migrateAddonDatabase(config, sequelize, logger);
    recordModuleDatabaseState(state);
    return state;
}

export interface ModulesHandle {
    degraded(): boolean;
    stopping(): boolean;
    stop(): Promise<void>;
}

/**
 * Starts the enabled add-ons. Returns null when add-ons are off, so the
 * caller leaves BananaFederation's behaviour untouched.
 */
export async function startModules(
    config: ModulesConfig,
    logger: ModuleLogger,
    factories: ModuleFactories
): Promise<ModulesHandle | null> {
    if (!config.enabled) {
        for (const warning of config.warnings)
            logger.warn(`[addons] ${warning}`);
        logger.info('[addons] Add-ons are disabled');
        return null;
    }
    // Settings that are only warnings while add-ons are on, such as a bad
    // BF_ADDONS_RESET_USER_ID, which leaves its one command off.
    for (const warning of config.warnings) logger.warn(`[addons] ${warning}`);
    if (moduleDatabaseState() === 'failed') {
        logger.error(
            '[addons] Add-ons are off because their migrations failed. The relay keeps running.'
        );
        return null;
    }

    const mode = new ModeController(config.initialMode);
    const boundary = new IsolationBoundary(mode, logger);
    const { addons, missing } = selectAddons(config, factories);
    for (const key of missing) {
        logger.warn(`[addons] ${key} is enabled but not implemented yet`);
    }

    const host = new ModuleHost(addons, {
        mode,
        boundary,
        logger,
        allowApply: config.allowApply,
    });
    const { started, failed } = await host.startAll();
    logger.info(
        `[addons] Mode ${mode.mode}, apply ${config.allowApply ? 'allowed' : 'not allowed'}. Started: ${started.join(', ') || 'none'}. Failed: ${failed.join(', ') || 'none'}.`
    );
    let stopping = false;
    return {
        degraded: () =>
            !!missing.length || !!failed.length || boundary.degraded(),
        stopping: () => stopping,
        stop: () => {
            stopping = true;
            return host.stopAll();
        },
    };
}

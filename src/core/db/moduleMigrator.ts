import * as historyResults from './moduleMigrations/00023-history-results';
import * as threadOwnership from './moduleMigrations/00022-thread-ownership';
import * as ownership from './moduleMigrations/00021-ownership';
import type { QueryInterface, Sequelize } from 'sequelize';
import { SequelizeStorage, Umzug, type RunnableMigration } from 'umzug';
import type { ModulesConfig } from '../config/modules';
import type { ModuleLogger } from '../modules/isolation';
import * as baseline from './moduleMigrations/00001-addon-baseline';
import * as appliedFields from './moduleMigrations/00002-object-map-applied-fields';
import * as adminApproval from './moduleMigrations/00003-settings-admin-approval';
import * as threads from './moduleMigrations/00004-threads';
import * as historyIdentity from './moduleMigrations/00005-history-identity';
import * as parkedMessages from './moduleMigrations/00006-parked-messages';
import * as historyResilience from './moduleMigrations/00007-history-resilience';
import * as enforceDrift from './moduleMigrations/00008-settings-enforce-drift';
import * as historySkipStreak from './moduleMigrations/00009-history-skip-streak';
import * as historyFailureTracking from './moduleMigrations/00010-history-failure-tracking';
import * as statusMessage from './moduleMigrations/00011-settings-status-message';
import * as destMissing from './moduleMigrations/00012-object-map-dest-missing';
import * as historyMentions from './moduleMigrations/00013-history-mentions';
import * as failureCounts from './moduleMigrations/00014-failure-counts';
import * as discordArchive from './moduleMigrations/00015-discord-archive';
import * as outcomes from './moduleMigrations/00020-history-outcomes';
import * as archiveReview from './moduleMigrations/00019-archive-review';
import * as recovery from './moduleMigrations/00018-thread-recovery';
import * as cleanup from './moduleMigrations/00017-identity-cleanup';
import * as nativeHistory from './moduleMigrations/00016-native-history';
import { MIGRATIONS_MODEL, MIGRATIONS_TABLE } from './schema';

/**
 * Add-on migrations, listed explicitly in order. The relay's migrations stay
 * in `src/core/db/migrations` and its own Umzug storage; these run after them
 * with a separate storage table, so the two never interleave.
 */
const MIGRATIONS: RunnableMigration<QueryInterface>[] = [
    { name: '00001-addon-baseline', up: baseline.up, down: baseline.down },
    {
        name: '00002-object-map-applied-fields',
        up: appliedFields.up,
        down: appliedFields.down,
    },
    {
        name: '00003-settings-admin-approval',
        up: adminApproval.up,
        down: adminApproval.down,
    },
    { name: '00004-threads', up: threads.up, down: threads.down },
    {
        name: '00005-history-identity',
        up: historyIdentity.up,
        down: historyIdentity.down,
    },
    {
        name: '00006-parked-messages',
        up: parkedMessages.up,
        down: parkedMessages.down,
    },
    {
        name: '00007-history-resilience',
        up: historyResilience.up,
        down: historyResilience.down,
    },
    {
        name: '00008-settings-enforce-drift',
        up: enforceDrift.up,
        down: enforceDrift.down,
    },
    {
        name: '00009-history-skip-streak',
        up: historySkipStreak.up,
        down: historySkipStreak.down,
    },
    {
        name: '00010-history-failure-tracking',
        up: historyFailureTracking.up,
        down: historyFailureTracking.down,
    },
    {
        name: '00011-settings-status-message',
        up: statusMessage.up,
        down: statusMessage.down,
    },
    {
        name: '00012-object-map-dest-missing',
        up: destMissing.up,
        down: destMissing.down,
    },
    {
        name: '00013-history-mentions',
        up: historyMentions.up,
        down: historyMentions.down,
    },
    {
        name: '00014-failure-counts',
        up: failureCounts.up,
        down: failureCounts.down,
    },
    {
        name: '00015-discord-archive',
        up: discordArchive.up,
        down: discordArchive.down,
    },
    {
        name: '00016-native-history',
        up: nativeHistory.up,
        down: nativeHistory.down,
    },
    { name: '00017-identity-cleanup', up: cleanup.up, down: cleanup.down },
    { name: '00018-thread-recovery', up: recovery.up, down: recovery.down },
    {
        name: '00019-archive-review',
        up: archiveReview.up,
        down: archiveReview.down,
    },
    { name: '00020-history-outcomes', up: outcomes.up, down: outcomes.down },
    { name: '00021-ownership', up: ownership.up, down: ownership.down },
    {
        name: '00022-thread-ownership',
        up: threadOwnership.up,
        down: threadOwnership.down,
    },
    {
        name: '00023-history-results',
        up: historyResults.up,
        down: historyResults.down,
    },
];

/** Ordered ledger names for upgrade and image verification. */
export const MODULE_MIGRATION_NAMES = Object.freeze(
    MIGRATIONS.map((m) => m.name)
);

export function createModuleUmzug(sequelize: Sequelize) {
    return new Umzug({
        migrations: MIGRATIONS,
        context: sequelize.getQueryInterface(),
        // Umzug reuses any model already registered under modelName, and
        // the relay registers the default 'SequelizeMeta' first. A distinct
        // name keeps add-on records out of the relay's table.
        storage: new SequelizeStorage({
            sequelize,
            modelName: MIGRATIONS_MODEL,
            tableName: MIGRATIONS_TABLE,
        }),
        logger: undefined,
    });
}

/** Applies pending add-on migrations. Returns the names it applied. */
export async function runModuleMigrations(
    sequelize: Sequelize,
    logger: ModuleLogger
): Promise<string[]> {
    const applied = await createModuleUmzug(sequelize).up();
    const names = applied.map((migration) => migration.name);
    if (names.length > 0) {
        logger.info(`[addons] Applied migrations: ${names.join(', ')}`);
    }
    return names;
}

/** Whether the add-on tables are ready: off, ready, or failed to migrate. */
export type ModuleDatabaseState = 'off' | 'ready' | 'failed';

/**
 * Prepares the add-on tables at startup. Does nothing when add-ons are off,
 * so a plain BananaFederation install never gets them. A failed migration is logged
 * and reported as 'failed', never thrown: the relay awaits this before the
 * relay starts, and the relay must start without the add-ons.
 */
export async function initModuleDatabase(
    config: ModulesConfig,
    sequelize: Sequelize,
    logger: ModuleLogger
): Promise<ModuleDatabaseState> {
    if (!config.enabled) return 'off';
    try {
        await runModuleMigrations(sequelize, logger);
        return 'ready';
    } catch (error) {
        logger.error(
            '[addons] Add-on migrations failed. Add-ons stay off; the relay keeps running.',
            error
        );
        return 'failed';
    }
}

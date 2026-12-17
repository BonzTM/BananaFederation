import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { Sequelize } from 'sequelize';
import type { ModulesConfig } from '../../../src/core/config/modules';
import {
    ModuleDatabaseError,
    initModuleDatabase,
    runModuleMigrations,
} from '../../../src/core/db/moduleMigrator';
import { createRecordingLogger } from '../../support/fakes';

const OFF: ModulesConfig = {
    enabled: false,
    guildSync: false,
    history: false,
    identity: false,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
    warnings: [],
};

describe('add-on migrations on SQLite', () => {
    const sqlite = new Sequelize({
        dialect: 'sqlite',
        storage: ':memory:',
        logging: false,
    });
    after(() => sqlite.close());

    it('refuses to run', async () => {
        await assert.rejects(
            runModuleMigrations(sqlite, createRecordingLogger()),
            ModuleDatabaseError
        );
    });

    it('does nothing while add-ons are off', async () => {
        const state = await initModuleDatabase(
            OFF,
            sqlite,
            createRecordingLogger()
        );
        assert.equal(state, 'off');
        const tables = await sqlite.getQueryInterface().showAllTables();
        assert.deepEqual(tables, []);
    });

    it('reports a failed migration instead of throwing', async () => {
        const logger = createRecordingLogger();
        const state = await initModuleDatabase(
            { ...OFF, enabled: true },
            sqlite,
            logger
        );
        assert.equal(state, 'failed');
        const errors = logger.entries.filter((e) => e.level === 'error');
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, /relay keeps running/);
        assert.ok(errors[0].meta[0] instanceof ModuleDatabaseError);
    });
});

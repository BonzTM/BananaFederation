import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Sequelize } from 'sequelize';
import type { ModulesConfig } from '../../../src/core/config/modules';
import { initModuleDatabase } from '../../../src/core/db/moduleMigrator';
import { createRecordingLogger } from '../../support/fakes';

const OFF: ModulesConfig = {
    enabled: false,
    guildSync: false,
    history: false,
    identity: false,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
};

describe('add-on migrations', () => {
    const failure = new Error('migration unavailable');
    const db = {
        getQueryInterface: () => {
            throw failure;
        },
    } as unknown as Sequelize;
    it('reports a failed migration instead of throwing', async () => {
        const logger = createRecordingLogger();
        const state = await initModuleDatabase(
            { ...OFF, enabled: true },
            db,
            logger
        );
        assert.equal(state, 'failed');
        const errors = logger.entries.filter((e) => e.level === 'error');
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, /relay keeps running/);
        assert.equal(errors[0].meta[0], failure);
    });
});

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Sequelize } from 'sequelize';
import { up } from '../../../../src/core/db/migrations/00004-message-link-channel-index';

it('cleans up a cancelled channel index build and reports the likely blocker', async (t) => {
    const db = new Sequelize({ dialect: 'postgres', logging: false });
    t.after(() => db.close());
    let invalid = false;
    let drops = 0;
    t.mock.method(db, 'query', async (sql: string) => {
        if (sql.startsWith('CREATE INDEX CONCURRENTLY')) {
            invalid = true;
            throw new Error('lock timeout');
        }
        if (sql.startsWith('DROP INDEX CONCURRENTLY IF EXISTS')) {
            drops++;
            invalid = false;
            return;
        }
        return invalid ? [{ valid: false, expected: true }] : [];
    });
    await assert.rejects(
        up({
            context: db.getQueryInterface(),
            name: '00004-message-link-channel-index.js',
        }),
        /long-running transaction or backup in the bridge database/
    );
    assert.equal(drops, 1);
    assert.equal(invalid, false);
});

it('retries a failed cleanup before rebuilding and verifies the new index', async (t) => {
    const db = new Sequelize({ dialect: 'postgres', logging: false });
    t.after(() => db.close());
    let valid: boolean | undefined;
    let blocked = true;
    const writes: string[] = [];
    t.mock.method(db, 'query', async (sql: string) => {
        if (sql.startsWith('CREATE INDEX')) {
            writes.push('create');
            valid = !blocked;
            if (blocked) throw new Error('lock timeout');
            return;
        }
        if (sql.startsWith('DROP INDEX')) {
            writes.push('drop');
            if (blocked) throw new Error('lock timeout');
            valid = undefined;
            return;
        }
        return valid === undefined ? [] : [{ valid, expected: true }];
    });
    const params = {
        context: db.getQueryInterface(),
        name: '00004-message-link-channel-index.js',
    };
    await assert.rejects(up(params), /cleanup also failed/);
    blocked = false;
    await up(params);
    await up(params);
    assert.deepEqual(writes, ['create', 'drop', 'drop', 'create']);
    assert.equal(valid, true);
});

for (const [code, reason, advice] of [
    ['55P03', 'lock timeout', /retry after.*backup/i],
    ['57014', 'statement timeout', /60-second.*build duration/i],
] as const) {
    it(
        'reports the PostgreSQL cause and recovery advice for ' + reason,
        async (t) => {
            const db = new Sequelize({ dialect: 'postgres', logging: false });
            t.after(() => db.close());
            const message = 'canceling statement due to ' + reason;
            const original = Object.assign(new Error(message), { code });
            t.mock.method(db, 'query', async (sql: string) => {
                if (sql.startsWith('CREATE INDEX'))
                    throw Object.assign(new Error('query failed'), {
                        original,
                    });
                return [];
            });
            await assert.rejects(up(indexParams(db)), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.ok(error.message.includes(message));
                assert.ok(error.message.includes('SQLSTATE ' + code));
                assert.match(error.message, advice);
                return true;
            });
        }
    );
}

function indexParams(db: Sequelize) {
    return {
        context: db.getQueryInterface(),
        name: '00004-message-link-channel-index.js',
    };
}

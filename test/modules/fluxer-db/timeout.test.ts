import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { Sequelize } from 'sequelize';
import { openFluxerDb } from '../../../src/modules/fluxer-db/pool';
import { OwnershipStore } from '../../../src/modules/name-sync/ownershipStore';

it('cuts off a silent pg query without reserving a bridge connection', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = simulateHang(t);
    const db = openFluxerDb(
        {
            host: 'localhost',
            database: 'test',
            user: 'test',
            password: 'fixture',
            port: 5432,
        },
        'timeout'
    );
    t.after(() => db.close());
    const store = new OwnershipStore({
        async query() {
            return [{}];
        },
        transaction() {
            assert.fail('transaction during dispatch');
        },
    } as unknown as Sequelize);
    const pending = store.run(
        'link',
        {
            discordUserId: '3',
            fluxerUserId: '4',
            stamp: 'epoch',
            previewAfter: null,
        },
        async () => {
            await db.rows('SELECT 1', []);
            return assert.fail();
        }
    );
    const check = assert.rejects(pending, /Query read timeout/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(20000);
    await check;
    assert.ok(started());
});

function simulateHang(t: import('node:test').TestContext) {
    const { Client } = createRequire(__filename)('pg');
    let started = false;
    t.mock.method(
        Sequelize.prototype,
        'query',
        function (this: {
            options: { dialectOptions: Record<string, number> };
        }) {
            const options = this.options.dialectOptions;
            assert.ok(options.connectionTimeoutMillis > 0);
            assert.equal(options.statement_timeout, 15000);
            assert.ok(
                options.query_timeout > 15000 && options.query_timeout <= 20000
            );
            // A disconnected client queues the query but never receives a response.
            const client = new Client(options);
            started = true;
            return client.query('SELECT 1');
        }
    );
    return () => started;
}

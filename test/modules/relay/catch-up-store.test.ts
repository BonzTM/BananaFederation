import { after, before, describe } from 'node:test';
import { Sequelize } from 'sequelize';
import { prepareRelay, relayCases } from './catch-up-store-cases';

/**
 * The relay's default database is SQLite (src/core/db/sequelize.ts), so the
 * catch-up queries over its tables must run there too: an in-memory one.
 */
describe('SqlCatchUpStore on SQLite', () => {
    let db: Sequelize;

    before(async () => {
        db = new Sequelize({
            dialect: 'sqlite',
            storage: ':memory:',
            logging: false,
        });
        await prepareRelay(db);
    });

    after(() => db.close());

    relayCases(() => db);
});

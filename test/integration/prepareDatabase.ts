import { Sequelize } from 'sequelize';

export async function prepareDatabase(base: string, suite: 'queue' | 'links') {
    const DATABASE =
        suite === 'queue'
            ? 'bananafederation_test_queue'
            : 'bananafederation_test_links';
    const admin = new Sequelize(base, { logging: false });
    try {
        await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
        await admin.query(`CREATE DATABASE ${DATABASE}`);
    } finally {
        await admin.close();
    }
    const parsed = new URL(base);
    Object.assign(process.env, {
        BF_DB_DIALECT: 'postgres',
        BF_DB_HOST: parsed.hostname,
        BF_DB_PORT: parsed.port || '5432',
        BF_DB_NAME: DATABASE,
        BF_DB_USER: decodeURIComponent(parsed.username),
        BF_DB_PASS: decodeURIComponent(parsed.password) || 'fixture',
        BF_DB_PASS_FILE: '',
    });
}

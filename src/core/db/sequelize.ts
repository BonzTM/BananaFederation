import { Sequelize } from 'sequelize';
import { DB_HOST, DB_NAME, DB_PASS, DB_PORT, DB_USER } from '../config/env';
import logger from '../logger/logger';

const sequelize = new Sequelize(DB_NAME, DB_USER, DB_PASS, {
    host: DB_HOST,
    port: DB_PORT,
    dialect: 'postgres',
    dialectOptions: {
        connectionTimeoutMillis: 10000,
        statement_timeout: 60000,
        lock_timeout: 10000,
    },
    logging: false,
});
logger.info('Using PostgreSQL database');

export default sequelize;

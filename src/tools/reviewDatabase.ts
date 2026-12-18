import { readFileSync } from 'node:fs';
import { Sequelize } from 'sequelize';
import {
    dialectSchema,
    toolPortSchema,
    reviewString,
} from '../core/config/config';
function required(env: NodeJS.ProcessEnv, key: string) {
    const value = reviewString.safeParse(env[key]);
    if (!value.success) throw new Error('Missing database setting');
    return value.data;
}

// Do not import the bot environment, initialize clients or run migrations.
export function openReviewDatabase(env: NodeJS.ProcessEnv) {
    return openOfflineDatabase(env, true);
}

export function openRotationDatabase(env: NodeJS.ProcessEnv) {
    return openOfflineDatabase(env, false);
}

function openOfflineDatabase(env: NodeJS.ProcessEnv, readOnly: boolean) {
    const dialect = dialectSchema.safeParse(env.BF_DB_DIALECT);
    if (!dialect.success) throw new Error('Invalid database dialect');
    const port = toolPortSchema.safeParse(env.BF_DB_PORT);
    if (!port.success) throw new Error('Invalid port');
    const password = env.BF_DB_PASS_FILE
        ? readFileSync(env.BF_DB_PASS_FILE, 'utf8').trim()
        : required(env, 'BF_DB_PASS');
    if (!password) throw new Error('Missing password');
    return new Sequelize(
        required(env, 'BF_DB_NAME'),
        required(env, 'BF_DB_USER'),
        password,
        {
            dialect: 'postgres',
            host: required(env, 'BF_DB_HOST'),
            port: port.data,
            logging: false,
            pool: { max: 1, min: 0, acquire: 15000 },
            dialectOptions: {
                connectionTimeoutMillis: 10000,
                statement_timeout: 30000,
                ...(readOnly ? {} : { query_timeout: 32000 }),
                lock_timeout: 5000,
                options:
                    (readOnly ? '-c default_transaction_read_only=on ' : '') +
                    '-c search_path=pg_catalog,public,pg_temp',
            },
        }
    );
}

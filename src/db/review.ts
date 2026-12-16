import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Sequelize } from 'sequelize';
import { OPEN_READONLY } from 'sqlite3';
function required(env: NodeJS.ProcessEnv, key: string) {
    const value = env[key];
    if (!value?.trim()) throw new Error('Missing database setting');
    return value;
}

// Do not import the bot environment, initialize clients or run migrations.
export function openReviewDatabase(env: NodeJS.ProcessEnv) {
    if (env.BF_DB_DIALECT === 'sqlite') {
        return new Sequelize({
            dialect: 'sqlite',
            storage: join(
                required(env, 'BF_CONFIG_PATH'),
                'bananafederation.sqlite'
            ),
            dialectOptions: { mode: OPEN_READONLY },
            logging: false,
        });
    }
    if (env.BF_DB_DIALECT !== 'postgres')
        throw new Error('Explicit database dialect required');
    const port = Number(env.BF_DB_PORT ?? '5432');
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error('Invalid port');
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
            port,
            logging: false,
            pool: { max: 1, min: 0, acquire: 15000 },
            dialectOptions: {
                connectionTimeoutMillis: 10000,
                statement_timeout: 30000,
                lock_timeout: 5000,
                options:
                    '-c default_transaction_read_only=on -c search_path=pg_catalog,public,pg_temp',
            },
        }
    );
}

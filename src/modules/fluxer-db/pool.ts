import { QueryTypes, Sequelize } from 'sequelize';
import type { FluxerDbSettings } from '../../core/config/modules';

/** Every query stops after this long. */
export const FLUXER_DB_STATEMENT_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = FLUXER_DB_STATEMENT_TIMEOUT_MS + 2_000;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 30_000;
/** Name sync works one author at a time; two connections are plenty. */
const MAX_CONNECTIONS = 2;

/** Runs one parameterised query and returns its rows. */
export interface FluxerDb {
    rows<T extends object>(sql: string, bind: readonly unknown[]): Promise<T[]>;
    close(): Promise<void>;
}

/**
 * A small, bounded connection to Fluxer's database, for BananaFederation's few
 * writes there. It uses Sequelize, which BananaFederation already depends on.
 */
export function openFluxerDb(
    settings: FluxerDbSettings,
    applicationName: string
): RotationConnection {
    if (settings.password === '') {
        throw new Error('Fluxer database password is empty');
    }
    const db = new Sequelize(
        settings.database,
        settings.user,
        settings.password,
        {
            host: settings.host,
            port: settings.port,
            dialect: 'postgres',
            logging: false,
            pool: {
                max: MAX_CONNECTIONS,
                min: 0,
                acquire: CONNECT_TIMEOUT_MS,
                idle: IDLE_TIMEOUT_MS,
            },
            dialectOptions: {
                query_timeout: QUERY_TIMEOUT_MS,
                statement_timeout: FLUXER_DB_STATEMENT_TIMEOUT_MS,
                connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
                application_name: applicationName,
            },
        }
    );
    return rotationConnection(db);
}

export type Reader = Pick<FluxerDb, 'rows'>;
export interface RotationConnection extends FluxerDb {
    locked<T>(id: string, work: (reader: Reader) => Promise<T>): Promise<T>;
}
export function rotationConnection(db: Sequelize): RotationConnection {
    return {
        async locked(id, work) {
            return db.transaction(async (transaction) => {
                const reader: Reader = {
                    rows: <T extends object>(
                        sql: string,
                        bind: readonly unknown[]
                    ) =>
                        db.query<T>(sql, {
                            transaction,
                            bind: [...bind],
                            type: QueryTypes.SELECT,
                        }),
                };
                await reader.rows("SET LOCAL lock_timeout = '3s'", []);
                await reader.rows('SELECT pg_advisory_xact_lock($1::bigint)', [
                    id,
                ]);
                return work(reader);
            });
        },
        rows: <T extends object>(sql: string, bind: readonly unknown[]) =>
            db.query<T>(sql, { bind: [...bind], type: QueryTypes.SELECT }),
        close: () => db.close(),
    };
}

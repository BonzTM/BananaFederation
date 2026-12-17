import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES } from './schema';
import { StoreDataError } from './storeData';

/** Arbitrary constant: 'bfsg' in ASCII. Shared by every bridge instance. */
export const LEADER_LOCK_KEY = 0x62667367;
/** 'bfhi': the history import loop. */
export const HISTORY_LOCK_KEY = 0x62666869;
/** 'bfid': the account-linking role sweep. */
export const IDENTITY_LOCK_KEY = 0x62666964;

export class PostgresLeaderLock {
    constructor(private readonly db: Sequelize) {
        if (db.getDialect() !== 'postgres') {
            throw new StoreDataError('guild-sync needs Postgres');
        }
    }

    async withLeaderLock<T>(
        holder: string,
        fn: (held: () => Promise<boolean>) => Promise<T>,
        key = LEADER_LOCK_KEY
    ): Promise<{ ran: true; value: T } | { ran: false }> {
        // A transaction-scoped advisory lock is released on commit, on
        // rollback and when the connection dies, so it never goes stale.
        return this.db.transaction(async (transaction) => {
            // The lock lives on this transaction's connection. If that
            // connection is gone, so is the lock, and writes must stop.
            const held = () =>
                this.db
                    .query('SELECT 1', { type: QueryTypes.SELECT, transaction })
                    .then(
                        () => true,
                        () => false
                    );
            const [row] = await this.db.query<{ locked: boolean }>(
                'SELECT pg_try_advisory_xact_lock($1) AS locked',
                {
                    bind: [key],
                    type: QueryTypes.SELECT,
                    transaction,
                }
            );
            if (!row?.locked) return { ran: false as const };
            if (key !== LEADER_LOCK_KEY) {
                return { ran: true as const, value: await fn(held) };
            }
            await this.db.query(
                `INSERT INTO ${TABLES.leaderLock} (id, holder, "acquiredAt", "heartbeatAt") VALUES (1, $1, now(), now())
                 ON CONFLICT (id) DO UPDATE SET holder = $1, "acquiredAt" = now(), "heartbeatAt" = now()`,
                { bind: [holder] }
            );
            return { ran: true as const, value: await fn(held) };
        });
    }
}

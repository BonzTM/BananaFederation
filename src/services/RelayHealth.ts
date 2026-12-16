import { QueryTypes, type Sequelize } from 'sequelize';

export interface RecoveryCounts {
    historyHolds: number;
    historyFailed: number;
    threadHolds: number;
    archiveBlocked: number;
    archiveFileProblems: number;
}

interface Sources {
    gateways: () => { discord: boolean; fluxer: boolean };
    database: () => Promise<boolean>;
    addons?: {
        migrated: boolean;
        degraded: () => boolean;
        stopping: () => boolean;
        read: () => Promise<RecoveryCounts>;
    };
}

// No test writes. Verify the base mapping table is accessible, and check
// read-only mode where the driver exposes it.
export async function databaseAvailable(db: Sequelize) {
    const postgres = db.getDialect() === 'postgres';
    if (!postgres && db.getDialect() !== 'sqlite') return false;
    const sql = postgres
        ? `SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
        AND has_table_privilege('message_links','INSERT') AND has_table_privilege('message_links','DELETE') AS writable
        FROM (SELECT count(*) FROM message_links WHERE false) AS probe`
        : 'SELECT query_only=0 AS writable FROM pragma_query_only, (SELECT count(*) FROM message_links WHERE 0)';
    const [row] = await db.query<{ writable: unknown }>(sql, {
        type: QueryTypes.SELECT,
    });
    return row?.writable === (postgres ? true : 1);
}

const MAX_AGE = 90_000;
function fresh(now: number, at: number) {
    return at > 0 && now >= at && now - at < MAX_AGE;
}

// A slow database gets at most one sample in flight. HTTP probes never
// launch database work. Optional add-on failures do not stop the base relay.
export class RelayHealth {
    private sources?: Sources;
    private sampling = false;
    private dbAt = 0;
    private dbOk = false;
    private addonAt = 0;
    private counts?: RecoveryCounts;

    constructor(private readonly now: () => number = Date.now) {}

    start(sources: Sources) {
        if (this.sources) throw new Error('Health already started');
        this.sources = sources;
        return this.sample();
    }

    async sample() {
        const sources = this.sources;
        if (!sources || this.sampling || sources.addons?.stopping()) return;
        this.sampling = true;
        try {
            const started = this.now();
            this.dbOk = await Promise.resolve()
                .then(() => sources.database())
                .catch(() => false);
            if (this.dbOk) this.dbAt = started;
            if (!this.dbOk || !sources.addons?.migrated) {
                this.counts = undefined;
                return;
            }
            const at = this.now();
            const addons = sources.addons;
            this.counts = await Promise.resolve()
                .then(() => addons.read())
                .catch(() => undefined);
            if (this.counts) this.addonAt = at;
        } finally {
            this.sampling = false;
        }
    }

    snapshot() {
        const now = this.now();
        const addons = this.sources?.addons;
        const { discord, fluxer } = this.sources?.gateways() ?? {
            discord: false,
            fluxer: false,
        };
        const database = this.dbOk && fresh(now, this.dbAt);
        const counts = fresh(now, this.addonAt) ? this.counts : undefined;
        return {
            ready: database && discord && fluxer && !addons?.stopping(),
            discord,
            fluxer,
            database,
            dbAt: this.dbAt,
            addonAt: this.addonAt,
            counts,
            enabled: !!addons,
            migrated: !!addons?.migrated,
            degraded:
                !!addons &&
                (!counts ||
                    addons.degraded() ||
                    !addons.migrated ||
                    counts.historyFailed > 0 ||
                    counts.archiveBlocked > 0 ||
                    counts.archiveFileProblems > 0),
        };
    }
}

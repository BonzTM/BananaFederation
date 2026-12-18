import { rotationCases, checkRotation } from './rotation-cases';
import { ownershipCases, ownershipLifecycle } from './ownership-cases';
import { storageProblem } from '../../src/modules/fluxer-db/layout';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { DataTypes, QueryTypes, Sequelize } from 'sequelize';
import { runModuleMigrations } from '../../src/core/db/moduleMigrator';
import { TABLES } from '../../src/core/db/schema';
import {
    bigintPart,
    bucketOf,
    bigintValue,
    messagePartitionKey,
    messageRowKey,
} from '../../src/modules/fluxer-db/keys';
import {
    keyFrom,
    PRIMARY_KEYS,
} from '../../src/modules/fluxer-db/rewrite/kvRows';
import { PostgresNameStore } from '../../src/modules/name-sync/store';
import { FluxerNameWriter } from '../../src/modules/fluxer-db/nameWriter';
import { createRecordingLogger } from '../support/fakes';

/** Name sync's SQL on Postgres: its store, and the Fluxer-side function. */
const url = process.env.BF_TEST_POSTGRES_URL;
const BRIDGE = 'bananafederation_test_names_bridge';
const FLUXER = 'bananafederation_test_names_fluxer';
const GUILD_LINK = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-000000000002';
const CHANNEL_LINK = '00000000-0000-4000-8000-000000000003';

function databaseUrl(base: string, name: string): string {
    const parsed = new URL(base);
    parsed.pathname = `/${name}`;
    return parsed.toString();
}

async function freshDatabase(name: string): Promise<Sequelize> {
    const admin = new Sequelize(url ?? '', { logging: false });
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.query(
        `DO $$ BEGIN CREATE ROLE bananafederation_bridge NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`
    );
    await admin.close();
    return new Sequelize(databaseUrl(url ?? '', name), { logging: false });
}

/** deploy/fluxer-bridge.sql without its psql-only directives. */
function bridgeFunctions(role = 'bananafederation_bridge'): string {
    const sql = readFileSync('deploy/fluxer-bridge.sql', 'utf8');
    return sql
        .slice(sql.indexOf('BEGIN;'))
        .replace(/\\if :install_(?:ownership|rotation)[\s\S]*?\\endif/g, '')
        .replace(/:'bridge_role'/g, `'${role}'`)
        .replace(/:"bridge_role"/g, `"${role}"`)
        .replace(":'guild_id'", "'100'")
        .replace(":'bot_id'", "'1564000000000000004'");
}

function install(ownership?: string, rotation?: string) {
    const db = new URL(url ?? '');
    const result = spawnSync(
        'psql',
        [
            '-X',
            '-w',
            '-v',
            'guild_id=100',
            '-v',
            'bot_id=1564000000000000004',
            ...(ownership === undefined
                ? []
                : ['-v', 'message_ownership=' + ownership]),
            ...(rotation === undefined
                ? []
                : ['-v', 'webhook_rotation=' + rotation]),
            '-f',
            'deploy/fluxer-bridge.sql',
        ],
        {
            encoding: 'utf8',
            timeout: 30000,
            env: {
                ...process.env,
                PGHOST: db.hostname,
                PGPORT: db.port || '5432',
                PGUSER: decodeURIComponent(db.username),
                PGPASSWORD: decodeURIComponent(db.password),
                PGDATABASE: FLUXER,
            },
        }
    );
    if (
        result.error &&
        'code' in result.error &&
        result.error.code === 'ENOENT'
    ) {
        throw new Error(
            'Installer tests require the PostgreSQL client (psql) on PATH.'
        );
    }
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
}

describe('name sync on Postgres', { skip: !url }, () => {
    let bridgeDb: Sequelize;
    let fluxer: Sequelize;

    async function createBridgeTables(bridgeDb: Sequelize) {
        const qi = bridgeDb.getQueryInterface();
        await qi.createTable('guild_links', {
            id: { type: DataTypes.UUID, primaryKey: true },
            createdAt: { type: DataTypes.DATE, allowNull: false },
        });
        await qi.createTable('channel_links', {
            id: { type: DataTypes.UUID, primaryKey: true },
            guildLinkId: { type: DataTypes.UUID },
            fluxerChannelId: { type: DataTypes.STRING },
            fluxerWebhookId: { type: DataTypes.STRING },
            fluxerWebhookToken: { type: DataTypes.STRING },
        });
        await qi.createTable('message_links', {
            createdAt: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
            id: { type: DataTypes.UUID, primaryKey: true },
            guildLinkId: { type: DataTypes.UUID },
            channelLinkId: { type: DataTypes.UUID },
            discordMessageId: { type: DataTypes.STRING },
            fluxerMessageId: { type: DataTypes.STRING },
        });
        await bridgeDb.query(
            `INSERT INTO guild_links (id, "createdAt") VALUES ($1, now())`,
            { bind: [GUILD_LINK] }
        );
        await runModuleMigrations(bridgeDb, createRecordingLogger());
    }

    async function seedCopies(bridgeDb: Sequelize) {
        await bridgeDb.query(
            `INSERT INTO channel_links (id, "guildLinkId", "fluxerChannelId", "fluxerWebhookId", "fluxerWebhookToken")
             VALUES ($1, $2, '300', '7', 'bridge-token')`,
            { bind: [CHANNEL_LINK, GUILD_LINK] }
        );
        await bridgeDb.query(
            `INSERT INTO ${TABLES.historyJobs} (id, "guildLinkId", kind, "discordId", status, "importWebhookId", "importWebhookToken", "createdAt", "updatedAt")
             VALUES ($1, $2, 'channel', '200', 'done', '8', 'import-token', now(), now())`,
            { bind: [JOB, GUILD_LINK] }
        );
        await bridgeDb.query(
            `INSERT INTO ${TABLES.historyMessages} ("discordMessageId", "jobId", "discordAuthorId", "fluxerMessageId", "fluxerTargetId", "inThread", "webhookId", "createdAt")
             VALUES ('11', $1, '500', '1011', '300', false, '8', now()), ('12', $1, '500', '1012', '300', false, '7', now())`,
            { bind: [JOB] }
        );
        await bridgeDb.query(
            `INSERT INTO message_links (id, "guildLinkId", "channelLinkId", "discordMessageId", "fluxerMessageId","createdAt")
             VALUES ('00000000-0000-4000-8000-000000000004', $1, $2, '13', '1013', now())`,
            { bind: [GUILD_LINK, CHANNEL_LINK] }
        );
        await bridgeDb.query(
            `INSERT INTO ${TABLES.archiveMessages} ("messageId", "channelId", "guildId", "authorId", "createdAt", raw, redacted, "fetchedAt")
             VALUES ('13', '200', '100', '500', now(), '{}'::jsonb, false, now())`
        );
    }

    before(async () => {
        bridgeDb = await freshDatabase(BRIDGE);
        await createBridgeTables(bridgeDb);
        await seedCopies(bridgeDb);
        fluxer = await freshDatabase(FLUXER);
        // Fluxer 583f230 fluxer_api/src/api/database/PostgresKvQueryExecutor.ts
        // ensurePostgresKvSchemaOnce with the default table name.
        await fluxer.query(`CREATE TABLE IF NOT EXISTS fluxer_kv (
                table_name text NOT NULL,
                partition_key text COLLATE "C" NOT NULL,
                row_key text COLLATE "C" NOT NULL,
                row_data jsonb NOT NULL,
                expires_at timestamptz,
                updated_at timestamptz NOT NULL DEFAULT now(),
                sort_id bigint,
                PRIMARY KEY (table_name, row_key)
            )`);
        install();
    });

    async function checkFunctions(ownership: boolean, rotation = false) {
        const [contract] = await fluxer.query(
            'SELECT installer_version FROM bananafederation.storage_contract()'
        );
        assert.deepEqual(contract, [{ installer_version: 3 }]);
        const functions = await fluxer.query<{
            name: string;
            definer: boolean;
            settings: string[];
            grants: string[];
        }>(
            `SELECT p.proname AS name, p.prosecdef AND p.proowner = current_user::regrole AS definer, p.proconfig AS settings,
                   ARRAY(SELECT CASE WHEN a.grantee = p.proowner THEN 'owner'
                                     WHEN a.grantee = 'bananafederation_bridge'::regrole THEN 'bridge'
                                     ELSE 'unexpected' END
                         FROM aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
                         WHERE a.privilege_type = 'EXECUTE' ORDER BY 1) AS grants
            FROM pg_proc p WHERE p.pronamespace = 'bananafederation'::regnamespace
            ORDER BY p.proname`,
            { type: QueryTypes.SELECT }
        );
        assert.deepEqual(
            functions.map((fn) => fn.name),
            [
                ...(ownership
                    ? ['give_messages_to_member', 'give_threads_to_member']
                    : []),
                'give_webhook_threads',
                'guild_allowed',
                'lower_created_buckets',
                ...(rotation ? ['rotate_webhook_token'] : []),
                'set_webhook_names',
                'storage_contract',
            ]
        );
        for (const fn of functions) {
            assert.equal(fn.definer, true, fn.name);
            assert.deepEqual(
                fn.settings,
                [
                    'search_path=pg_catalog, pg_temp',
                    ...(fn.name === 'give_messages_to_member' ||
                    fn.name === 'give_threads_to_member' ||
                    fn.name === 'rotate_webhook_token'
                        ? ['lock_timeout=3s']
                        : []),
                ],
                fn.name
            );
            assert.deepEqual(fn.grants, ['bridge', 'owner'], fn.name);
        }
    }

    async function checkDefault() {
        await checkFunctions(false);
        await assert.rejects(
            fluxer.transaction(async (transaction) => {
                await fluxer.query('SET LOCAL ROLE bananafederation_bridge', {
                    transaction,
                });
                await fluxer.query(
                    "SELECT * FROM bananafederation.give_messages_to_member('100','123','{}'::text[],'{}'::text[],false)",
                    { transaction }
                );
            }),
            (error: unknown) =>
                error instanceof Error &&
                'original' in error &&
                error.original instanceof Error &&
                'code' in error.original &&
                error.original.code === '42883'
        );
    }

    it('limits definer functions to the owner and bridge and withdraws ownership by default', async () => {
        await checkDefault();
        install('on');
        await checkFunctions(true);
        const snapshot = () =>
            fluxer.query(
                "SELECT oid, proacl FROM pg_proc WHERE pronamespace = 'bananafederation'::regnamespace ORDER BY oid",
                { type: QueryTypes.SELECT }
            );
        const before = await snapshot();
        for (const value of ['off', 'true', 'ON', '', 'unknown']) {
            assert.throws(() => install(value), /message_ownership must be on/);
            assert.deepEqual(await snapshot(), before);
        }
        install();
        await checkDefault();
    });

    it('installs independent rotation and ownership grants and rejects bad options atomically', async () => {
        for (const ownership of [undefined, 'on']) {
            for (const rotation of ['on', undefined]) {
                install(ownership, rotation);
                for (const value of ['off', 'ON', 'true', '', 'unknown']) {
                    assert.throws(
                        () => install(undefined, value),
                        /webhook_rotation must be on/
                    );
                }
                await checkFunctions(!!ownership, !!rotation);
                await checkRotation(fluxer, !!rotation);
            }
        }
        install();
    });

    describe('with rotation enabled', () => {
        before(() => install(undefined, 'on'));
        after(() => install());
        rotationCases(
            () => fluxer,
            () => bridgeDb,
            () =>
                new Sequelize(databaseUrl(url ?? '', FLUXER), {
                    logging: false,
                    dialectOptions: {
                        options: '-c role=bananafederation_bridge',
                    },
                })
        );
    });

    describe('with ownership enabled', () => {
        before(() => install('on'));
        ownershipCases(() => fluxer);
    });

    for (const [change, expected] of [
        ['', null],
        [
            'ALTER TABLE public.fluxer_kv DROP COLUMN sort_id',
            /missing column sort_id/,
        ],
        [
            'ALTER TABLE public.fluxer_kv ALTER COLUMN sort_id TYPE text',
            /sort_id has type text, expected bigint/,
        ],
        [
            'ALTER TABLE public.fluxer_kv DROP CONSTRAINT fluxer_kv_pkey, ADD PRIMARY KEY (row_key, table_name)',
            /different primary key/,
        ],
        [
            'DROP FUNCTION bananafederation.storage_contract()',
            /storage_contract missing.*Re-run/,
        ],
    ] as const) {
        it(
            'checks storage as the bridge after ' + (change || 'installation'),
            async () => {
                const transaction = await fluxer.transaction();
                try {
                    if (change) await fluxer.query(change, { transaction });
                    await fluxer.query(
                        'SET LOCAL ROLE bananafederation_bridge',
                        { transaction }
                    );
                    const problem = await storageProblem({
                        rows: <T extends object>(sql: string) =>
                            fluxer.query<T>(sql, {
                                transaction,
                                type: QueryTypes.SELECT,
                            }),
                    });
                    if (expected) assert.match(problem ?? '', expected);
                    else assert.equal(problem, null);
                } finally {
                    await transaction.rollback();
                }
            }
        );
    }

    for (const relation of [
        'public.fluxer_kv',
        'bananafederation.allowed_guilds',
    ]) {
        it('denies bridge reads of ' + relation, async () => {
            await assert.rejects(
                fluxer.transaction(async (transaction) => {
                    await fluxer.query(
                        'SET LOCAL ROLE bananafederation_bridge',
                        { transaction }
                    );
                    await fluxer.query(`SELECT 1 FROM ${relation} LIMIT 0`, {
                        transaction,
                    });
                }),
                /permission denied for table/
            );
        });
    }

    it('leaves a fresh database alone and upgrades the old schema once', async () => {
        const migrate = readFileSync(
            'deploy/migrate-from-bifrost.sql',
            'utf8'
        ).replace(/^\\set ON_ERROR_STOP on$/m, '');
        const transaction = await fluxer.transaction();
        const run = (sql: string) => fluxer.query(sql, { transaction });
        try {
            await run('ALTER SCHEMA bananafederation RENAME TO saved_install');
            await run(migrate);
            const [fresh] = await run(
                "SELECT to_regnamespace('bananafederation') AS schema_name"
            );
            assert.deepEqual(fresh, [{ schema_name: null }]);
            await run(`CREATE ROLE bifrost_bridge NOLOGIN;
                CREATE SCHEMA bifrost;
                CREATE FUNCTION bifrost.set_webhook_names(text[],text) RETURNS int LANGUAGE sql AS 'SELECT 0'`);
            await run(migrate);
            await run(migrate);
            const [renamed] =
                await run(`SELECT to_regnamespace('bifrost') AS old,
                to_regprocedure('bananafederation.set_webhook_names(text[],text)') IS NOT NULL AS moved`);
            assert.deepEqual(renamed, [{ old: null, moved: true }]);
            await run(
                bridgeFunctions('bifrost_bridge')
                    .replace('BEGIN;', '')
                    .replace('COMMIT;', '')
            );
            await run('SET LOCAL ROLE bifrost_bridge');
            const [result] =
                await run(`SELECT bananafederation.guild_allowed('100','1564000000000000004') AS allowed,
                bananafederation.set_webhook_names('{}','test','{}') AS changed,
                to_regprocedure('bananafederation.set_webhook_names(text[],text)') AS obsolete`);
            assert.deepEqual(result, [
                { allowed: true, changed: 0, obsolete: null },
            ]);
        } finally {
            await transaction.rollback();
        }
    });

    it('refuses a bridge that owns the scope table even after revocation', async () => {
        const install = bridgeFunctions()
            .replace('BEGIN;', '')
            .replace('COMMIT;', '');
        await assert.rejects(
            fluxer.transaction(async (transaction) => {
                await fluxer.query(
                    `ALTER TABLE bananafederation.allowed_guilds OWNER TO bananafederation_bridge;
                     REVOKE ALL ON bananafederation.allowed_guilds FROM bananafederation_bridge;
                     ${install}`,
                    { transaction }
                );
                throw new Error('Installer accepted table ownership');
            }),
            /Bridge role bananafederation_bridge must not own/
        );
    });

    it('refuses a non-inherited role that the bridge can assume', async () => {
        const install = bridgeFunctions()
            .replace('BEGIN;', '')
            .replace('COMMIT;', '');
        await assert.rejects(
            fluxer.transaction(async (transaction) => {
                await fluxer.query(
                    `
                CREATE ROLE name_sync_test_owner NOLOGIN;
                GRANT UPDATE ON public.fluxer_kv TO name_sync_test_owner;
                GRANT name_sync_test_owner TO bananafederation_bridge WITH INHERIT FALSE, SET TRUE;
                ${install}`,
                    { transaction }
                );
                throw new Error('Installer accepted role membership');
            }),
            /must not be a member of another role/
        );
    });

    it('removes legacy grants and overloads on upgrade and preserves other guilds', async () => {
        await fluxer.query(`
            CREATE TABLE bananafederation.allowed_targets (channel_id text);
            CREATE FUNCTION bananafederation.set_webhook_names(text[],text) RETURNS int LANGUAGE sql AS 'SELECT 0';
            CREATE FUNCTION bananafederation.give_webhook_threads(text) RETURNS int LANGUAGE sql AS 'SELECT 0';
            INSERT INTO bananafederation.allowed_guilds VALUES ('999','123');
        `);
        install();
        const [result] = await fluxer.query(
            `
            SELECT to_regclass('bananafederation.allowed_targets') AS targets,
                   to_regprocedure('bananafederation.set_webhook_names(text[],text)') AS names,
                   to_regprocedure('bananafederation.give_webhook_threads(text)') AS threads,
                   bananafederation.guild_allowed('999','123') AS retained`,
            { type: QueryTypes.SELECT }
        );
        assert.deepEqual(result, {
            targets: null,
            names: null,
            threads: null,
            retained: true,
        });
    });

    async function channel(
        id: string,
        guild: string | null,
        type: number,
        owner?: string,
        deleted = false
    ) {
        const data = {
            channel_id: bigintValue(id),
            soft_deleted: deleted,
            guild_id: guild ? bigintValue(guild) : null,
            type,
            owner_id: owner ? bigintValue(owner) : null,
        };
        await fluxer.query(
            `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data)
             VALUES ('channels', $1, $1, $2::jsonb)`,
            {
                bind: [
                    keyFrom(data, PRIMARY_KEYS.channels),
                    JSON.stringify(data),
                ],
            }
        );
    }

    function nameWriter() {
        return new FluxerNameWriter({
            rows: <T extends object>(sql: string, bind: readonly unknown[]) =>
                fluxer.query<T>(sql, {
                    bind: [...bind],
                    type: QueryTypes.SELECT,
                }),
        });
    }

    it('allows the bridge role to run probes without allowing direct writes', async () => {
        await fluxer.transaction(async (transaction) => {
            await fluxer.query('SET LOCAL ROLE bananafederation_bridge', {
                transaction,
            });
            const [rights] = await fluxer.query<{
                direct: boolean;
                scope: boolean;
            }>(
                `SELECT
                has_table_privilege('public.fluxer_kv','UPDATE') AS direct,
                has_table_privilege('bananafederation.allowed_guilds','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS scope`,
                { transaction, type: QueryTypes.SELECT }
            );
            assert.deepEqual(rights, { direct: false, scope: false });
            const writer = new FluxerNameWriter({
                rows: <T extends object>(
                    sql: string,
                    bind: readonly unknown[]
                ) =>
                    fluxer.query<T>(sql, {
                        bind: [...bind],
                        transaction,
                        type: QueryTypes.SELECT,
                    }),
            });
            const bot = '1564000000000000004';
            assert.equal(await writer.check(createRecordingLogger()), true);
            const logger = createRecordingLogger();
            assert.equal(await writer.allows('100', bot, logger), true);
            assert.equal(await writer.allows('101', bot, logger), false);
            assert.equal(await writer.allows('100', '42', logger), false);
        });
    });

    it('limits name maintenance to active, sync-created threads on this link', async () => {
        await bridgeDb.query(
            `INSERT INTO ${TABLES.objectMap} (id, "guildLinkId", kind, "discordId", "fluxerId", state, "missingCount", "createdBySync", "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, 'thread', '101', '301', 'active', 0, true, now(), now()),
                (gen_random_uuid(), $1, 'thread', '102', '302', 'active', 0, false, now(), now())`,
            { bind: [GUILD_LINK] }
        );
        const store = new PostgresNameStore(bridgeDb);
        assert.deepEqual(await store.threadScope(GUILD_LINK), {
            threads: ['301'],
            hooks: ['7'],
        });
        assert.deepEqual(await store.threadScope(JOB), {
            threads: [],
            hooks: [],
        });
        assert.equal((await store.oldestNative(JOB, 10)).size, 0);
    });

    after(async () => {
        await bridgeDb.close();
        await fluxer.close();
    });

    it('finds every copy of an author, with the token of the webhook that sent it', async () => {
        const store = new PostgresNameStore(bridgeDb);
        const copies = await store.copies(GUILD_LINK, '500');
        const byId = Object.fromEntries(
            copies.map((c) => [c.messageId, c.webhookToken])
        );
        assert.deepEqual(byId, {
            '1011': 'import-token',
            '1012': 'bridge-token',
            '1013': 'bridge-token',
        });
    });

    it('finds the archived names of a member', async () => {
        const store = new PostgresNameStore(bridgeDb);
        await bridgeDb.query(
            `INSERT INTO ${TABLES.archiveMembers} ("guildId", "userId", username, "globalName", nick, avatar, "serverAvatar", "inGuild", "seenAt")
             VALUES ('100', '600', 'old', 'Old Name', null, null, null, false, now())`
        );
        assert.deepEqual(await store.archivedNames('100', '600'), {
            nick: null,
            globalName: 'Old Name',
            username: 'old',
        });
        assert.equal(await store.archivedNames('100', '601'), null);
        await bridgeDb.query(
            `INSERT INTO ${TABLES.archiveMessages} ("messageId", "channelId", "guildId", "authorId", "createdAt", raw, redacted, "fetchedAt")
             VALUES ('14', '200', '100', '602', now(), $1::jsonb, false, now())`,
            {
                bind: [
                    JSON.stringify({
                        author: {
                            id: '602',
                            username: 'Deleted User',
                            global_name: null,
                        },
                    }),
                ],
            }
        );
        assert.deepEqual(await store.archivedNames('100', '602'), {
            nick: null,
            globalName: null,
            username: 'Deleted User',
        });
    });

    it("lowers a channel's search bound only when it is above the bucket", async () => {
        for (const [id, bucket] of [
            ['950', 434],
            ['951', 100],
            ['952', 434],
        ] as const) {
            await channel(id, id === '952' ? '101' : '100', 0);
            await fluxer.query(
                `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data) VALUES ('channel_state', $1, $1, $2::jsonb)`,
                {
                    bind: [
                        bigintPart(id),
                        JSON.stringify({
                            channel_id: bigintValue(id),
                            created_bucket: bucket,
                        }),
                    ],
                }
            );
        }
        const writer = nameWriter();
        // 573091117793280000 is in bucket 158.
        const oldest = new Map([
            ['950', '573091117793280000'],
            ['951', '573091117793280000'],
            ['952', '573091117793280000'],
        ]);

        assert.equal(
            await writer.lowerBuckets(new Map([['951', '573091117793280000']])),
            0
        );
        assert.equal(await writer.lowerBuckets(oldest), 1);
        assert.equal(await writer.lowerBuckets(oldest), 0);
        const rows = await fluxer.query<{ id: string; b: number }>(
            `SELECT row_data->'channel_id'->>'value' AS id, (row_data->>'created_bucket')::int AS b
             FROM fluxer_kv WHERE table_name = 'channel_state' ORDER BY 1`,
            { type: QueryTypes.SELECT }
        );
        assert.deepEqual(rows, [
            { id: '950', b: 158 },
            { id: '951', b: 100 },
            { id: '952', b: 434 },
        ]);
        assert.equal(await writer.lowerBuckets(new Map([['950', '1']])), 1);
        await fluxer.query(
            `DELETE FROM fluxer_kv WHERE table_name = 'channel_state'`
        );
    });

    it("retries authors that ran out of tries, and finds each channel's oldest moved copy", async () => {
        const store = new PostgresNameStore(bridgeDb);
        await bridgeDb.query(
            `INSERT INTO ${TABLES.nameSync} ("guildId", "discordUserId", dirty, failures) VALUES ('100', '700', false, 5)`
        );
        await store.retryFailed();
        const [row] = await bridgeDb.query<{
            dirty: boolean;
            failures: number;
        }>(
            `SELECT dirty, failures FROM ${TABLES.nameSync} WHERE "discordUserId" = '700'`,
            { type: QueryTypes.SELECT }
        );
        assert.deepEqual(row, { dirty: true, failures: 0 });
        await bridgeDb.query(
            `UPDATE ${TABLES.historyMessages} SET native = true WHERE "discordMessageId" IN ('11', '12')`
        );
        assert.deepEqual(
            [...(await store.oldestNative(GUILD_LINK, 10))],
            [['300', '11']]
        );
        await bridgeDb.query(
            `DELETE FROM ${TABLES.nameSync} WHERE "discordUserId" = '700'`
        );
        await bridgeDb.query(
            `UPDATE ${TABLES.historyMessages} SET native = false`
        );
    });

    it('seeds authors once, and tracks what was applied', async () => {
        const store = new PostgresNameStore(bridgeDb);
        await store.seed('100', GUILD_LINK);
        await store.seed('100', GUILD_LINK);
        assert.deepEqual(await store.due('100', 10), [
            { discordUserId: '500', appliedName: null },
        ]);
        await store.applied('100', '500', 'Jake', new Date());
        assert.deepEqual(await store.due('100', 10), []);
        await store.markDirty('500');
        assert.deepEqual(await store.due('100', 10), [
            { discordUserId: '500', appliedName: 'Jake' },
        ]);
    });

    async function message(
        channelId: string,
        messageId: string,
        fields: object
    ) {
        const data = {
            channel_id: bigintValue(channelId),
            message_id: bigintValue(messageId),
            bucket: bucketOf(messageId),
            webhook_name: 'Old',
            ...fields,
        };
        await fluxer.query(
            `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data, sort_id)
             VALUES ('messages', $1, $2, $3::jsonb, $4)`,
            {
                bind: [
                    messagePartitionKey(channelId, messageId),
                    messageRowKey(channelId, messageId),
                    JSON.stringify(data),
                    messageId,
                ],
            }
        );
        return { channelId, messageId, webhookId: '8', webhookToken: null };
    }

    it('renames only matching webhook copies without a user author in an allowed thread', async () => {
        await channel('300', '100', 11, '8');
        await channel('301', '101', 11, '8');
        await channel('302', null, 1);
        await channel('303', '100', 11, '8', true);
        const hook = { webhook_id: bigintValue('8') };
        const copies = [
            await message('300', '1011', hook),
            await message('300', '1012', {
                webhook_id: bigintValue('7'),
                author_id: bigintValue('9'),
            }),
            await message('300', '1013', {}),
            await message('301', '1014', hook),
            await message('302', '1015', hook),
            await message('303', '1016', hook),
            await message('304', '1017', hook),
            await message('300', '1018', { webhook_id: '8' }),
        ];
        const writer = nameWriter();
        assert.equal(
            await writer.rename([{ ...copies[0], webhookId: '9' }], 'Jake'),
            0
        );
        assert.equal(
            await writer.rename([{ ...copies[1], webhookId: '7' }], 'Jake'),
            0
        );
        assert.equal(await writer.rename(copies, 'Jake'), 1);
        assert.equal(await writer.rename(copies, 'Jake'), 0);
        const names = await fluxer.query<{ id: string; name: string }>(
            `SELECT row_data->'message_id'->>'value' AS id, row_data->>'webhook_name' AS name FROM fluxer_kv WHERE table_name = 'messages' ORDER BY 1`,
            { type: QueryTypes.SELECT }
        );
        assert.deepEqual(
            names.map((n) => n.name),
            ['Jake', 'Old', 'Old', 'Old', 'Old', 'Old', 'Old', 'Old']
        );
        await assert.rejects(writer.rename(copies, ''));
    });

    it('requires the full live channel key before authorizing a rename', async () => {
        const copy = await message('305', '1019', {
            webhook_id: bigintValue('8'),
        });
        await fluxer.query(
            `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data)
             VALUES ('channels', $1, $1, $2::jsonb)`,
            {
                bind: [
                    bigintPart('305'),
                    JSON.stringify({
                        channel_id: bigintValue('305'),
                        guild_id: bigintValue('100'),
                        soft_deleted: false,
                        type: 11,
                    }),
                ],
            }
        );
        const writer = nameWriter();
        assert.equal(await writer.rename([copy], 'Jake'), 0);
        await channel('305', '100', 11);
        assert.equal(await writer.rename([copy], 'Jake'), 1);
    });

    async function insertThreads() {
        for (const id of ['7', '8']) {
            const data = {
                webhook_id: bigintValue(id),
                webhook_token: 'fixture',
            };
            await fluxer.query(
                `INSERT INTO fluxer_kv (table_name, partition_key, row_key, row_data)
                 VALUES ('webhooks', $1, $1, $2::jsonb)`,
                {
                    bind: [
                        keyFrom(data, ['webhook_id', 'webhook_token']),
                        JSON.stringify(data),
                    ],
                }
            );
        }
        await channel('901', '100', 11, '7');
        await channel('902', '100', 11, '55');
        await channel('903', '100', 0, '7');
        await channel('904', '100', 10, '7');
        await channel('905', '101', 11, '7');
        await channel('906', '100', 12, '8');
        await channel('907', '100', 11, '7', true);
    }

    it('gives new webhook-owned threads only to the registered bot in their guild', async () => {
        await insertThreads();
        const writer = nameWriter();
        assert.equal(
            await writer.giveWebhookThreads('42', '100', {
                threads: ['901'],
                hooks: ['7'],
            }),
            0
        );
        assert.equal(
            await writer.giveWebhookThreads('1564000000000000004', '101', {
                threads: ['905'],
                hooks: ['7'],
            }),
            0
        );
        const bot = '1564000000000000004';
        const scope = {
            threads: ['901', '902', '903', '905', '906', '907'],
            hooks: ['7', '55'],
        };
        assert.equal(await writer.giveWebhookThreads(bot, '100', scope), 1);
        assert.equal(await writer.giveWebhookThreads(bot, '100', scope), 0);
        assert.equal(
            await writer.giveWebhookThreads(bot, '100', {
                threads: ['904', '906'],
                hooks: ['7', '8'],
            }),
            2
        );
        const owners = await fluxer.query<{ id: string; owner: string }>(
            `SELECT row_data->'channel_id'->>'value' AS id, row_data->'owner_id'->>'value' AS owner
             FROM fluxer_kv WHERE table_name = 'channels' AND row_data->'channel_id'->>'value' BETWEEN '901' AND '907' ORDER BY 1`,
            { type: QueryTypes.SELECT }
        );
        assert.deepEqual(
            owners.map((o) => o.owner),
            [bot, '55', '7', bot, '7', bot, '7']
        );
    });
    it('resumes four ownership sources across opt-out, unlink and relink', () =>
        ownershipLifecycle(bridgeDb, GUILD_LINK));
});

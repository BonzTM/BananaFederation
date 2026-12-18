import { up as migrate } from '../../src/core/db/migrations/00005-webhook-token-pending';
import { rotationConnection } from '../../src/modules/fluxer-db/pool';
import { bridgeStore } from '../../src/tools/rotationStore';
import { parseRotation, runRotation } from '../../src/tools/webhookRotation';

import assert from 'node:assert/strict';
import { before, after, it } from 'node:test';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { rotationProblem } from '../../src/modules/fluxer-db/rotation';

const tag = (value: string) => ({ __fluxer_type: 'bigint', value });
const key = (...parts: unknown[]) =>
    parts.map((p) => JSON.stringify(p)).join('\u001f');
const old = 'A'.repeat(64),
    next = 'B'.repeat(64),
    other = 'C'.repeat(64);
const hook = tag('907'),
    channel = tag('902'),
    guild = tag('100');
const data = {
    webhook_id: hook,
    webhook_token: old,
    type: 1,
    guild_id: guild,
    channel_id: channel,
    creator_id: tag('1564000000000000004'),
    name: 'fixture',
    avatar_hash: null,
    source_channel_id: null,
    source_guild_id: null,
    version: 9,
};
const args = ['100', '907', old, next, true];
const changed = (index: number, value: unknown) =>
    args.map((v, i) => (i === index ? value : v));
const call =
    'SELECT bananafederation.rotate_webhook_token($1,$2,$3,$4,$5) AS outcome';
const role = 'SET LOCAL ROLE bananafederation_bridge';
function queries(db: Sequelize, transaction: Transaction) {
    return <T extends object = Record<string, unknown>>(
        sql: string,
        bind: readonly unknown[] = []
    ) =>
        db.query<T>(sql, {
            transaction,
            bind: [...bind],
            type: QueryTypes.SELECT,
        });
}
type Run = ReturnType<typeof queries>;
async function seed(run: Run) {
    const insert = (name: string, k: string, row: object, part = k) =>
        run(
            `INSERT INTO fluxer_kv(table_name,row_key,partition_key,row_data,updated_at)
        VALUES ($1,$2,$3,$4::jsonb,'2000-01-01')`,
            [name, k, part, JSON.stringify(row)]
        );
    await insert('channels', key(channel, false), {
        channel_id: channel,
        soft_deleted: false,
        guild_id: guild,
    });
    await insert('webhooks', key(hook, old), data);
    await insert('webhooks_by_channel_id', key(channel, hook), {
        channel_id: channel,
        webhook_id: hook,
    });
    await insert('webhooks_by_guild_id', key(guild, hook), {
        guild_id: guild,
        webhook_id: hook,
    });
    await insert(
        'webhooks_by_source_channel_id',
        key(channel, hook),
        { source_channel_id: channel, webhook_id: hook, guild_id: guild },
        key(channel)
    );
}

async function isolated(db: Sequelize, test: (run: Run) => Promise<void>) {
    const tx = await db.transaction();
    try {
        await test(queries(db, tx));
    } finally {
        await tx.rollback();
    }
}

export function checkRotation(db: Sequelize, enabled: boolean) {
    return isolated(db, async (rows) => {
        await rows(role);
        const problem = await rotationProblem({ rows });
        if (enabled) assert.equal(problem, null);
        else {
            assert.match(problem ?? '', /-v webhook_rotation=on/);
            await refusal(rows, args, '42883');
        }
    });
}

async function refusal(
    run: Run,
    values: unknown[],
    code: string,
    message?: string
) {
    await assert.rejects(run(call, values), (e: unknown) => {
        const cause = (e as { parent: Record<string, string> }).parent;
        assert.ok(
            !Object.values(cause)
                .concat(cause.message, cause.stack)
                .some((v) => typeof v === 'string' && /[A-Za-z0-9]{64}/.test(v))
        );
        assert.equal(cause.code, code);
        assert.ok(!cause.detail && (!cause.hint || code === '42883'));
        if (message) assert.ok(cause.message === message);
        return true;
    });
}

function invalidCases(db: () => Sequelize) {
    for (const [label, index, value] of [
        ['malformed new token', 3, '-'.repeat(64)],
        ['equal tokens', 3, old],
        ['bad current', 2, 'x'],
        ['null apply', 4, null],
        ['overflow', 1, '9223372036854775808'],
        ['invalid guild', 0, 'abc'],
    ] as const) {
        it('rejects ' + label, () =>
            isolated(db(), async (run) => {
                await run(role);
                await refusal(
                    run,
                    changed(index, value),
                    'P0001',
                    'Invalid rotation arguments'
                );
            })
        );
    }
    for (const [label, change] of Object.entries({
        'another guild': { guild_id: tag('101') },
        'another creator': { creator_id: tag('999') },
        'channel follower': { type: 2 },
        'wrong row ID': { webhook_id: tag('909') },
        'wrong row token': { webhook_token: other },
        'untagged channel': { channel_id: '902' },
    })) {
        it('refuses ' + label, () =>
            isolated(db(), async (run) => {
                await seed(run);
                await run(
                    "UPDATE fluxer_kv SET row_data=row_data||$1::jsonb WHERE table_name='webhooks'",
                    [JSON.stringify(change)]
                );
                await run(role);
                await refusal(run, args, 'BF010', 'Webhook unavailable');
            })
        );
    }
}

function storageCases(db: () => Sequelize) {
    for (const [label, change] of Object.entries({
        'wrong partition': "partition_key='bad'",
        expiry: 'expires_at=now()',
        'sort ID': 'sort_id=1',
        'deleted channel':
            "row_data=jsonb_set(row_data,'{soft_deleted}','true')",
        'foreign channel':
            "row_data=jsonb_set(row_data,'{guild_id,value}','\"999\"')",
    })) {
        it('refuses ' + label, () =>
            isolated(db(), async (run) => {
                await seed(run);
                await run(
                    'UPDATE fluxer_kv SET ' + change + ' WHERE table_name=$1',
                    [label.includes('channel') ? 'channels' : 'webhooks']
                );
                await run(role);
                await refusal(run, args, 'BF010', 'Webhook unavailable');
            })
        );
    }
}
function conflictCases(db: () => Sequelize) {
    for (const [label, value] of [
        ['two rows', other],
        ['new key exists', next],
    ]) {
        it('refuses ' + label, () =>
            isolated(db(), async (run) => {
                await seed(run);
                await run(
                    "INSERT INTO fluxer_kv(table_name,partition_key,row_key,row_data) VALUES ('webhooks',$1,$1,$2)",
                    [
                        key(hook, value),
                        JSON.stringify({ ...data, webhook_token: value }),
                    ]
                );
                await run(role);
                await refusal(run, args, 'BF011', 'Ambiguous webhook');
            })
        );
    }
    it('redacts unique violation detail during update', () =>
        isolated(db(), async (run) => {
            await seed(run);
            await run(
                "INSERT INTO fluxer_kv(table_name,partition_key,row_key,row_data) VALUES ('webhooks',$1,$1,$2)",
                [
                    key(tag('908'), next),
                    JSON.stringify({
                        ...data,
                        webhook_id: tag('908'),
                        webhook_token: next,
                    }),
                ]
            );
            await run(
                "CREATE UNIQUE INDEX collision ON fluxer_kv ((row_data->>'webhook_token')) WHERE table_name='webhooks'"
            );
            await run(role);
            await refusal(run, args, 'BF011', 'Ambiguous webhook');
        }));
}

function lockCase(db: () => Sequelize) {
    it('takes no probe lock and redacts apply lock timeout', async () => {
        const connection = db();
        await connection.transaction((tx) => seed(queries(connection, tx)));
        try {
            await isolated(connection, async (reader) => {
                await reader(role);
                assert.deepEqual(await reader(call, changed(4, false)), [
                    { outcome: 'would_rotate' },
                ]);
                await isolated(connection, async (locker) => {
                    await locker(
                        "SELECT 1 FROM fluxer_kv WHERE table_name='webhooks' FOR UPDATE NOWAIT"
                    );
                    await refusal(reader, args, '55P03');
                });
            });
        } finally {
            await connection.query(
                'DELETE FROM fluxer_kv WHERE row_key=ANY($1::text[])',
                {
                    bind: [
                        [
                            key(hook, old),
                            key(hook, next),
                            key(channel, false),
                            key(channel, hook),
                            key(guild, hook),
                        ],
                    ],
                }
            );
        }
    });
}

export function rotationCases(
    db: () => Sequelize,
    bridge: () => Sequelize,
    connect: () => Sequelize
) {
    flowCases(db, bridge, connect);
    it('times out behind the webhook advisory lock', () =>
        isolated(db(), async (locker) => {
            await locker('SELECT pg_advisory_xact_lock(907::bigint)');
            await isolated(db(), async (run) => {
                await seed(run);
                await run(role);
                await refusal(run, args, '55P03');
            });
        }));
    accessCases(db);
    invalidCases(db);
    storageCases(db);
    conflictCases(db);
    lockCase(db);
    it('rotates only the credential and timestamp once', () =>
        isolated(db(), async (run) => {
            await seed(run);
            const snapshot = () =>
                run('SELECT * FROM fluxer_kv ORDER BY table_name,row_key');
            const before = await snapshot();
            await run(role);
            assert.deepEqual(await run(call, changed(4, false)), [
                { outcome: 'would_rotate' },
            ]);
            await run('RESET ROLE');
            assert.ok(
                JSON.stringify(await snapshot()) === JSON.stringify(before)
            );
            await run(role);
            assert.deepEqual(await run(call, args), [{ outcome: 'rotated' }]);
            assert.deepEqual(await run(call, args), [{ outcome: 'already' }]);
            await run('RESET ROLE');
            const after = await snapshot();
            const row = after.find((r) => r.table_name === 'webhooks')!;
            const original = before.find((r) => r.table_name === 'webhooks')!;
            assert.ok(Number(row.updated_at) > Number(original.updated_at));
            Object.assign(original, {
                row_key: key(hook, next),
                partition_key: key(hook, next),
                updated_at: row.updated_at,
                row_data: { ...data, webhook_token: next },
            });
            const { isDeepStrictEqual } = await import('node:util');
            assert.ok(isDeepStrictEqual(after, before));
        }));
}
function accessCases(db: () => Sequelize) {
    for (const [label, index, value] of [
        ['unknown ID', 1, '911'],
        ['wrong current', 2, other],
    ] as const) {
        it('masks ' + label, () =>
            isolated(db(), async (run) => {
                await seed(run);
                await run(role);
                await refusal(
                    run,
                    changed(index, value),
                    'BF010',
                    'Webhook unavailable'
                );
            })
        );
    }
    it('rejects unregistered guild', () =>
        isolated(db(), async (run) => {
            await run(role);
            await refusal(
                run,
                changed(0, '999'),
                'P0001',
                'Guild not registered'
            );
        }));
    it('denies role without EXECUTE', () =>
        isolated(db(), async (run) => {
            await run(
                'REVOKE EXECUTE ON FUNCTION bananafederation.rotate_webhook_token(text,text,text,text,boolean) FROM bananafederation_bridge'
            );
            await run(role);
            await refusal(run, args, '42501');
        }));
}

const group = '00000000-0000-4000-8000-000000000907';
const pending =
    'INSERT INTO fluxer_webhook_rotations ("webhookId","pendingToken") VALUES (\'907\',$1)';
async function setupFlow(bridge: Sequelize) {
    await migrate({ name: 'rotation', context: bridge.getQueryInterface() });
    await bridge.query(
        'ALTER TABLE guild_links ADD COLUMN "fluxerGuildId" text'
    );
    await bridge.query(
        `INSERT INTO guild_links(id,"fluxerGuildId","createdAt") VALUES ($1,'100',now())`,
        { bind: [group] }
    );
}

async function seedStores(bridge: Sequelize, historyOnly: boolean) {
    if (!historyOnly)
        await bridge.query(
            `INSERT INTO channel_links(id,"guildLinkId","fluxerChannelId","fluxerWebhookId","fluxerWebhookToken")
        VALUES ($1,$1,'902','907',$2)`,
            { bind: [group, old] }
        );
    for (const source of ['401', '402'])
        await bridge.query(insertJob, { bind: [group, source, old] });
}
const insertJob = `INSERT INTO addon_history_jobs(id,"guildLinkId",kind,"discordId","fluxerId",status,"importWebhookId","importWebhookToken","createdAt","updatedAt")
        VALUES (gen_random_uuid(),$1,'channel',$2,'902','done','907',$3,now(),now())`;

async function checkHistoryLock(bridge: Sequelize) {
    await isolated(bridge, async (writer) => {
        await writer("SET LOCAL lock_timeout = '250ms'");
        await assert.rejects(
            writer(insertJob, [group, '403', other]),
            (error: unknown) =>
                (error as { parent?: { code?: string } })?.parent?.code ===
                '55P03'
        );
    });
}
async function cleanupFlow(db: Sequelize, bridge: Sequelize) {
    await bridge.query(
        `DELETE FROM fluxer_webhook_rotations; DELETE FROM channel_links WHERE "fluxerWebhookId"='907'; DELETE FROM addon_history_jobs WHERE "importWebhookId"='907'`
    );
    await db.query('DELETE FROM fluxer_kv WHERE row_key=ANY($1::text[])', {
        bind: [
            [
                key(hook, old),
                key(hook, next),
                key(channel, false),
                key(channel, hook),
                key(guild, hook),
            ],
        ],
    });
}
async function race(bridge: Sequelize, mode: string, step: number) {
    if (
        (mode === 'stage current' && step === 1) ||
        (mode === 'finish link current' && step === 2)
    )
        await bridge.query(
            `UPDATE channel_links SET "fluxerWebhookToken"=$1 WHERE "fluxerWebhookId"='907'`,
            { bind: [other] }
        );
    if (mode === 'finish insert' && step === 2)
        await bridge.query(insertJob, { bind: [group, '403', other] });
    if (mode === 'stage pending' && step === 1)
        await bridge.query(pending, { bind: [other] });
    if ((mode === 'finish pending' && step === 2) || mode === 'clear pending')
        await bridge.query(
            'UPDATE fluxer_webhook_rotations SET "pendingToken"=$1',
            { bind: [other] }
        );
    if ((mode === 'finish current' && step === 2) || mode === 'clear current')
        await bridge.query(
            `UPDATE addon_history_jobs SET "importWebhookToken"=$1 WHERE "importWebhookId"='907' AND "discordId"='401'`,
            { bind: [other] }
        );
}

async function runFlow(
    db: Sequelize,
    bridge: Sequelize,
    connect: () => Sequelize,
    mode: string
) {
    const store = bridgeStore(bridge);
    const lines: string[] = [];
    const recovering = mode.startsWith('clear');
    if (recovering) await bridge.query(pending, { bind: [next] });
    let step = 0;
    const status = await runRotation(
        {
            ...store,
            busy: async () => false,
            open: () => rotationConnection(connect()),
            generate: () => next,
            get: fetch,
            write: (line) => lines.push(line),
            transaction: async (work) => {
                step++;
                if (!recovering && step === 1) {
                    const [row] = await db.query<{ free: boolean }>(
                        'SELECT pg_try_advisory_xact_lock(907::bigint) AS free',
                        { type: QueryTypes.SELECT }
                    );
                    assert.equal(row.free, false);
                }
                await race(bridge, mode, step);
                return store.transaction(async (query) => {
                    await work(query);
                    if (mode === 'finish lock' && step === 2)
                        await checkHistoryLock(bridge);
                });
            },
        },
        parseRotation([
            '--fluxer-channel',
            '902',
            recovering ? '--recover' : '--apply',
        ])
    );
    assert.ok(!/[A-Za-z0-9]{64}/.test(lines.join('')) && lines.length === 2);
    assert.equal(JSON.parse(lines[0]).webhooks, 1);
    if (mode === 'clear locked')
        assert.ok(lines[1].includes('55P03') && lines[1].includes('uncertain'));
    return status;
}
async function verifyFlow(
    db: Sequelize,
    bridge: Sequelize,
    mode: string,
    success: boolean
) {
    const rotated = success || mode.startsWith('finish');
    const rows = await db.query(
        "SELECT 1 FROM fluxer_kv WHERE table_name='webhooks' AND row_key=$1",
        { bind: [key(hook, rotated ? next : old)], type: QueryTypes.SELECT }
    );
    assert.equal(rows.length, 1);
    const [state] = await bridge.query<{
        pending: string | null;
        links: string[] | null;
        jobs: string[];
    }>(
        `SELECT
        (SELECT "pendingToken" FROM fluxer_webhook_rotations WHERE "webhookId"='907') pending,
        (SELECT array_agg("fluxerWebhookToken") FROM channel_links WHERE "fluxerWebhookId"='907') links,
        (SELECT array_agg("importWebhookToken" ORDER BY "discordId") FROM addon_history_jobs WHERE "importWebhookId"='907') jobs`,
        { type: QueryTypes.SELECT }
    );
    const expected = success ? next : old;
    assert.ok(
        state.pending ===
            (success || mode === 'stage current'
                ? null
                : mode.endsWith('pending')
                  ? other
                  : next)
    );
    if (mode !== 'history')
        assert.ok(
            state.links?.[0] ===
                (['stage current', 'finish link current'].includes(mode)
                    ? other
                    : expected)
        );
    assert.ok(
        state.jobs.length === (mode === 'finish insert' ? 3 : 2) &&
            (mode !== 'finish insert' || state.jobs[2] === other) &&
            state.jobs[1] === expected &&
            state.jobs[0] ===
                (['finish current', 'clear current'].includes(mode)
                    ? other
                    : expected)
    );
}
function flowCases(
    db: () => Sequelize,
    bridge: () => Sequelize,
    connect: () => Sequelize
) {
    before(() => setupFlow(bridge()));
    after(async () => {
        await bridge().query('DELETE FROM guild_links WHERE id=$1', {
            bind: [group],
        });
    });
    for (const mode of [
        'stage current',
        'stage pending',
        'finish current',
        'finish pending',
        'finish insert',
        'finish lock',
        'finish link current',
        'clear current',
        'clear pending',
        'clear locked',
        'both',
        'history',
    ]) {
        it('runs guarded rotation across both databases: ' + mode, async () => {
            await db().transaction((tx) => seed(queries(db(), tx)));
            try {
                await seedStores(bridge(), mode === 'history');
                const success = ['both', 'history', 'finish lock'].includes(
                    mode
                );
                const run = async () =>
                    assert.equal(
                        await runFlow(db(), bridge(), connect, mode),
                        success ? 0 : 2
                    );
                if (mode === 'clear locked')
                    await isolated(db(), async (locker) => {
                        await locker(
                            'SELECT pg_advisory_xact_lock(907::bigint)'
                        );
                        await run();
                    });
                else await run();
                await verifyFlow(db(), bridge(), mode, success);
            } finally {
                await cleanupFlow(db(), bridge());
            }
        });
    }
}

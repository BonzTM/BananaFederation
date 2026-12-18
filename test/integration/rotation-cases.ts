import assert from 'node:assert/strict';
import { it } from 'node:test';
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

export function rotationCases(db: () => Sequelize) {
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

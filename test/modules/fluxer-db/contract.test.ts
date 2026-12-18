import { ownershipCapability } from '../../../src/modules/fluxer-db/ownershipWriter';
import { rotationProblem } from '../../../src/modules/fluxer-db/rotation';
import {
    ownershipLayout,
    rotationLayout,
} from '../../../src/modules/fluxer-db/contract';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { STORAGE, PRIMARY_KEYS } from '../../../src/modules/fluxer-db/contract';
import { layoutDifference } from '../../../src/modules/fluxer-db/layout';
import { FluxerNameWriter } from '../../../src/modules/fluxer-db/nameWriter';
import {
    bigintValue,
    bigintPart,
    messagePartitionKey,
    messageRowKey,
    reactionRowKey,
} from '../../../src/modules/fluxer-db/keys';
import { keyFrom } from '../../../src/modules/fluxer-db/rewrite/kvRows';
import { createRecordingLogger } from '../../support/fakes';

const valid = {
    ownership_layout: ownershipLayout,
    installer_version: 2,
    column_types: STORAGE.columns,
    primary_key: STORAGE.primaryKey,
};
it('accepts the installed layout', () =>
    assert.equal(layoutDifference(valid), null));
const missing = { ...STORAGE.columns } as Record<string, string>;
delete missing.sort_id;
for (const [delta, reason] of [
    [{ column_types: missing }, 'missing column sort_id'],
    [
        { column_types: { ...STORAGE.columns, extra: 'text' } },
        'unexpected column extra',
    ],
    [
        { column_types: { ...STORAGE.columns, row_data: 'json' } },
        'column row_data has type json, expected jsonb',
    ],
    [{ primary_key: null }, 'different primary key (none)'],
    [
        { primary_key: 'PRIMARY KEY (row_key, table_name)' },
        'different primary key (PRIMARY KEY (row_key, table_name))',
    ],
    [{ column_types: null }, 'missing relation'],
    [{ column_types: [] }, 'invalid storage metadata'],
] as const) {
    it('reports ' + reason, () =>
        assert.ok(layoutDifference({ ...valid, ...delta })?.includes(reason))
    );
}

for (const [state, failure, expected] of [
    [
        'old installer',
        { installer_version: 0 },
        /version 0, required 2.*Re-run deploy\/fluxer-bridge.sql/,
    ],
    [
        'missing function',
        Object.assign(new Error(), { parent: { code: '42883' } }),
        /storage_contract missing.*required 2.*Re-run/,
    ],
    [
        'layout mismatch',
        { ...valid, column_types: missing },
        /storage changed.*missing column sort_id.*will not write/,
    ],
    [
        'temporary failure',
        new Error('private connection details'),
        /database check failed.*Retrying/,
    ],
    ['malformed response', {}, /invalid response/],
] as const) {
    it(
        'blocks all write probes during ' + state + ' and recovers',
        async () => {
            const logger = createRecordingLogger();
            let fixed = false;
            const calls: string[] = [];
            const writer = new FluxerNameWriter({
                rows: async <T extends object>(sql: string) => {
                    calls.push(sql);
                    if (!sql.includes('storage_contract'))
                        return [{ changed: 0 }] as unknown as T[];
                    if (!fixed && failure instanceof Error) throw failure;
                    return [fixed ? valid : failure] as unknown as T[];
                },
            });
            assert.equal(await writer.check(logger), false);
            assert.equal(await writer.check(logger), false);
            assert.ok(calls.every((sql) => sql.includes('storage_contract')));
            assert.equal(logger.entries.length, 1);
            assert.equal(logger.entries[0].level, 'error');
            assert.match(logger.entries[0].message, expected);
            assert.doesNotMatch(logger.entries[0].message, /private/);
            fixed = true;
            assert.equal(await writer.check(logger), true);
            assert.match(logger.entries[1].message, /passed/);
            assert.ok(calls.some((sql) => sql.includes('set_webhook_names')));
            fixed = false;
            assert.equal(await writer.check(logger), false);
            assert.equal(logger.entries.length, 3);
        }
    );
}

it('reports each distinct cause once during an outage', async () => {
    const logger = createRecordingLogger();
    const old = { installer_version: 0 };
    const responses = [old, { ...valid, primary_key: null }, old];
    const writer = new FluxerNameWriter({
        rows: async <T extends object>() =>
            [responses.shift()] as unknown as T[],
    });
    for (let i = 0; i < 3; i++) assert.equal(await writer.check(logger), false);
    assert.equal(logger.entries.length, 2);
    assert.match(logger.entries[0].message, /installer version 0/);
    assert.match(logger.entries[1].message, /different primary key/);
});

// Fluxer 583f230 fluxer_api/src/api/database/PostgresKvQueryExecutor.ts
// encodeValue, valueKey and keyFromColumns for the scalar values used here.
type Scalar = bigint | string | number | boolean | Date;

function encodeValue(value: Scalar) {
    if (typeof value === 'bigint')
        return { __fluxer_type: 'bigint', value: value.toString() };
    if (value instanceof Date)
        return { __fluxer_type: 'date', value: value.toISOString() };
    return value;
}

function upstreamKey(...values: Scalar[]) {
    return values
        .map((value) => JSON.stringify(encodeValue(value)))
        .join('\u001f');
}

// Fluxer 583f230 fluxer_api/src/api/Tables.ts, primaryKey from each symbol.
const upstreamKeys = {
    users: ['user_id'],
    guild_members: ['guild_id', 'user_id'],
    // Channels
    channels: ['channel_id', 'soft_deleted'],
    // ChannelState
    channel_state: ['channel_id'],
    // ChannelMessageBuckets
    channel_message_buckets: ['channel_id', 'bucket'],
    // ChannelEmptyBuckets
    channel_empty_buckets: ['channel_id', 'bucket'],
    // Messages
    messages: ['channel_id', 'bucket', 'message_id'],
    // MessageReactions
    message_reactions: [
        'channel_id',
        'bucket',
        'message_id',
        'emoji_id',
        'emoji_name',
        'user_id',
    ],
    // ChannelPins
    channel_pins: ['channel_id', 'pinned_timestamp', 'message_id'],
    // AttachmentLookup
    attachment_lookup: ['channel_id', 'attachment_id', 'filename'],
    // MessagesByAuthorV2
    messages_by_author_id_v2: ['author_id', 'message_id'],
    // ReadStates
    read_states: ['user_id', 'channel_id'],
    // ThreadState
    thread_state: ['thread_id'],
    // ThreadStats
    thread_stats: ['thread_id'],
    // ThreadsByParent
    threads_by_parent: ['parent_id', 'thread_id'],
    // ActiveThreadsByGuild
    active_threads_by_guild: ['guild_id', 'thread_id'],
    // ArchivedThreadsByParent
    archived_threads_by_parent: [
        'parent_id',
        'is_private',
        'archive_timestamp',
        'thread_id',
    ],
    // ThreadMembers
    thread_members: ['thread_id', 'user_id'],
    // ThreadMembersByUser
    thread_members_by_user: [
        'user_id',
        'guild_id',
        'parent_id',
        'is_private',
        'thread_id',
    ],
    // AttachmentDecayById
    attachment_decay_by_id: ['attachment_id'],
    // AttachmentDecayByExpiry
    attachment_decay_by_expiry: [
        'expiry_bucket',
        'expires_at',
        'attachment_id',
    ],
    // Webhooks
    webhooks: ['webhook_id', 'webhook_token'],
    // GuildThreadState
    guild_thread_state: ['guild_id'],
    // UserGuildSettings
    user_guild_settings: ['user_id', 'guild_id'],
} as const;

function sample(column: string, index: number) {
    if (column.endsWith('_id')) return BigInt(100 + index);
    if (column.endsWith('_timestamp') || column === 'expires_at')
        return new Date('2026-12-01T00:00:00.000Z');
    if (column === 'soft_deleted' || column === 'is_private') return false;
    if (column === 'bucket' || column === 'expiry_bucket') return 42;
    return column + '"\u001f';
}

it('covers every declared table', () => {
    assert.deepEqual(
        Object.keys(PRIMARY_KEYS).sort(),
        Object.keys(upstreamKeys).sort()
    );
});

for (const table of Object.keys(
    upstreamKeys
) as (keyof typeof upstreamKeys)[]) {
    it('matches the Fluxer key for ' + table, () => {
        const columns = upstreamKeys[table];
        assert.deepEqual(PRIMARY_KEYS[table], columns);
        const values = columns.map(sample);
        const stored = Object.fromEntries(
            columns.map((column, i) => {
                const value = encodeValue(values[i]);
                // jsonb can return the tag after the value.
                const field =
                    typeof value === 'object'
                        ? {
                              value: value.value,
                              __fluxer_type: value.__fluxer_type,
                          }
                        : value;
                return [column, field];
            })
        );
        assert.equal(
            keyFrom(stored, PRIMARY_KEYS[table]),
            upstreamKey(...values)
        );
    });
}

function keyFixture() {
    // fluxer_common/js/fluxer-snowflake/src/SnowflakeBuckets.ts makeBucket
    const id = BigInt('1575600000000000011');
    const bucket = Number((id >> BigInt(22)) / BigInt(864000000));
    const channel = BigInt(27);
    const name = '🎉"\u001f';
    // fluxer_api/src/api/Tables.ts Channels, ChannelState, Messages, MessageReactions
    const row = {
        channel_id: bigintValue('27'),
        soft_deleted: false,
        bucket,
        message_id: bigintValue(String(id)),
        emoji_id: bigintValue('0'),
        emoji_name: name,
        user_id: bigintValue('8'),
    };
    return { id, bucket, channel, name, row };
}

it('matches Fluxer channel, state, partition and message encodings', () => {
    const { id, bucket, channel, row } = keyFixture();
    assert.equal(bigintPart('27'), upstreamKey(channel));
    assert.equal(
        keyFrom(row, PRIMARY_KEYS.channels),
        upstreamKey(channel, false)
    );
    assert.equal(
        keyFrom(row, PRIMARY_KEYS.channel_state),
        upstreamKey(channel)
    );
    assert.equal(
        messagePartitionKey('27', String(id)),
        upstreamKey(channel, bucket)
    );
    const message = upstreamKey(channel, bucket, id);
    assert.equal(messageRowKey('27', String(id)), message);
    assert.equal(keyFrom(row, PRIMARY_KEYS.messages), message);
});

it('matches Fluxer reaction encoding including escaped emoji names', () => {
    const { id, bucket, channel, name, row } = keyFixture();
    const reaction = upstreamKey(
        channel,
        bucket,
        id,
        BigInt(0),
        name,
        BigInt(8)
    );
    assert.equal(
        reactionRowKey({
            channelId: '27',
            messageId: String(id),
            emojiId: '0',
            emojiName: name,
            userId: '8',
        }),
        reaction
    );
    assert.equal(keyFrom(row, PRIMARY_KEYS.message_reactions), reaction);
});

it('rejects changed ownership metadata before probing', async () => {
    const calls: string[] = [];
    const writer = new FluxerNameWriter({
        async rows<T extends object>(sql: string) {
            calls.push(sql);
            return [
                {
                    ...valid,
                    ownership_layout: {
                        ...ownershipLayout,
                        users: ['user_id'],
                    },
                },
            ] as unknown as T[];
        },
    });
    assert.equal(await writer.check(createRecordingLogger()), false);
    assert.equal(calls.length, 1);
});

it('matches installer version and ownership field order in the SQL contract', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync('deploy/fluxer-bridge.sql', 'utf8');
    const { ROTATION_INSTALLER_VERSION } =
        await import('../../../src/modules/fluxer-db/contract');
    assert.ok(
        sql.includes(
            `SELECT ${ROTATION_INSTALLER_VERSION} AS installer_version`
        )
    );
    const metadata = sql.match(/contype = 'p'\),\s*'([^']+)'::jsonb/);
    assert.ok(metadata);
    assert.deepEqual(JSON.parse(metadata[1]), ownershipLayout);
    const rotation = sql.match(/::jsonb,\s*'([^']+)'::jsonb;/);
    assert.ok(rotation);
    assert.deepEqual(JSON.parse(rotation[1]), rotationLayout);
});

it('keeps name sync and ownership working on v2 without a rotation reinstall', async () => {
    const db = {
        async rows<T extends object>(sql: string) {
            const row = sql.includes('storage_contract')
                ? valid
                : sql.includes('has_function_privilege')
                  ? { available: true }
                  : { changed: 0 };
            return [row] as unknown as T[];
        },
    };
    assert.equal(
        await new FluxerNameWriter(db).check(createRecordingLogger()),
        true
    );
    assert.equal((await ownershipCapability(db)).messages, true);
    assert.match((await rotationProblem(db)) ?? '', /-v webhook_rotation=on/);
});

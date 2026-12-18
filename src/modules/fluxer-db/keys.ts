/**
 * Fluxer's key format for rows in its `fluxer_kv` table, for the few
 * writes BananaFederation makes there directly (docs/design/history-rewrite.md).
 *
 * Source, Fluxer commit 583f230:
 * - Each key part is `JSON.stringify(encodeValue(part))`, joined with
 *   U+001F (fluxer_api/src/api/database/PostgresKvQueryExecutor.ts keyFromColumns, valueKey).
 * - A bigint encodes as {"__fluxer_type":"bigint","value":"<decimal>"},
 *   in that key order (PostgresKvQueryExecutor.ts encodeValue).
 * - A message's bucket is its 10-day window:
 *   (id >> 22) / 864000000 (fluxer_common/js/fluxer-snowflake/src/SnowflakeBuckets.ts makeBucket).
 */

import { TIMESTAMP_SHIFT, snowflakeMillis } from '../../core/util/snowflake';

const SEPARATOR = '\u001f';
const SNOWFLAKE = /^\d{1,20}$/;
/** 2^64: a snowflake is an unsigned 64-bit number. */
const MAX_SNOWFLAKE = BigInt('18446744073709551616');
const BUCKET_MS = BigInt(864_000_000);

export class FluxerKeyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'FluxerKeyError';
    }
}

/** Checks a snowflake string and returns it as a bigint. */
export function snowflake(id: string): bigint {
    if (!SNOWFLAKE.test(id)) throw new FluxerKeyError(`Not a snowflake: ${id}`);
    const value = BigInt(id);
    if (value >= MAX_SNOWFLAKE) throw new FluxerKeyError(`Out of range: ${id}`);
    return value;
}

/** A bigint as Fluxer stores it inside row_data. */
export function bigintValue(id: string): {
    __fluxer_type: 'bigint';
    value: string;
} {
    return { __fluxer_type: 'bigint', value: snowflake(id).toString() };
}

/** A bigint key part, exactly as Fluxer writes it. */
export function bigintPart(id: string): string {
    return JSON.stringify(bigintValue(id));
}

/** The 10-day bucket a message ID falls in. */
export function bucketOf(messageId: string): number {
    return Number((snowflake(messageId) >> TIMESTAMP_SHIFT) / BUCKET_MS);
}

/** The time a snowflake encodes. */
export function snowflakeTime(id: string): Date {
    const ms = snowflakeMillis(snowflake(id));
    return new Date(ms);
}

/** Partition key of a `messages` row: channel and bucket. */
export function messagePartitionKey(channelId: string, messageId: string) {
    return [bigintPart(channelId), String(bucketOf(messageId))].join(SEPARATOR);
}

/** Row key of a `messages` row: channel, bucket and message. */
export function messageRowKey(channelId: string, messageId: string): string {
    return [
        messagePartitionKey(channelId, messageId),
        bigintPart(messageId),
    ].join(SEPARATOR);
}

/**
 * Row key of a `message_reactions` row: channel, bucket, message, emoji
 * ID (0 for a Unicode emoji), emoji name and user (Tables.ts MessageReactions).
 */
export function reactionRowKey(fields: {
    channelId: string;
    messageId: string;
    emojiId: string;
    emojiName: string;
    userId: string;
}): string {
    return [
        messagePartitionKey(fields.channelId, fields.messageId),
        bigintPart(fields.messageId),
        bigintPart(fields.emojiId),
        JSON.stringify(fields.emojiName),
        bigintPart(fields.userId),
    ].join(SEPARATOR);
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    FluxerKeyError,
    bucketOf,
    messagePartitionKey,
    messageRowKey,
    reactionRowKey,
    snowflakeTime,
} from '../../../src/modules/fluxer-db/keys';

// Synthetic IDs in the Fluxer key format observed on 2026-11-27.
const CHANNEL = '1575000000000000006';
const MESSAGE = '1575600000000000011';
const B = (id: string) => `{"__fluxer_type":"bigint","value":"${id}"}`;

describe('Fluxer row keys', () => {
    it('puts a message in its 10-day bucket', () => {
        assert.equal(bucketOf(MESSAGE), 434);
        assert.equal(bucketOf('0'), 0);
    });

    it('builds message keys exactly as Fluxer stores them', () => {
        assert.equal(
            messagePartitionKey(CHANNEL, MESSAGE),
            `${B(CHANNEL)}\u001f434`
        );
        assert.equal(
            messageRowKey(CHANNEL, MESSAGE),
            `${B(CHANNEL)}\u001f434\u001f${B(MESSAGE)}`
        );
    });

    it('builds a reaction key exactly as Fluxer stores it', () => {
        const key = reactionRowKey({
            channelId: CHANNEL,
            messageId: '1575600000000000010',
            emojiId: '0',
            emojiName: '🦃',
            userId: '1564000000000000004',
        });
        assert.equal(
            key,
            `${B(CHANNEL)}\u001f434\u001f${B('1575600000000000010')}\u001f${B('0')}\u001f"🦃"\u001f${B('1564000000000000004')}`
        );
    });

    it('reads the time a Discord ID encodes, as both share the epoch', () => {
        // Discord's documented example ID: 2016-04-30 11:18:25.796 UTC.
        assert.equal(
            snowflakeTime('175928847299117063').toISOString(),
            '2016-04-30T11:18:25.796Z'
        );
    });

    it('refuses anything that is not a snowflake', () => {
        assert.throws(() => bucketOf('12a'), FluxerKeyError);
        assert.throws(() => bucketOf(''), FluxerKeyError);
        assert.throws(() => bucketOf('99999999999999999999'), FluxerKeyError);
    });
});

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { planThread } from '../../../../src/modules/fluxer-db/rewrite/threadPlan';
import { bigintValue as big } from '../../../../src/modules/fluxer-db/keys';

// Tables.UserGuildSettings and PostgresKvQueryExecutor.encodeValue.
const key =
    '{"__fluxer_type":"bigint","value":"31"}\u001f{"__fluxer_type":"bigint","value":"41"}';
const muted = {
    muted: true,
    collapsed: false,
    flags: 1,
    message_notifications: null,
    mute_config: null,
    unread_badges: null,
};
const other = [big('66'), { ...muted, muted: false }];
function settings(value: unknown, rowKey = key) {
    return planThread({
        oldId: '31',
        newId: '21',
        botUserId: '42',
        webhookIds: new Set(),
        copies: new Map(),
        starterRaw: null,
        emojis: new Map(),
        replyTarget: () => null,
        now: new Date(0),
        rows: [
            {
                table_name: 'user_guild_settings',
                partition_key: key,
                row_key: rowKey,
                sort_id: null,
                row_data: {
                    user_id: big('31'),
                    guild_id: big('41'),
                    version: 3,
                    channel_overrides: { __fluxer_type: 'map', value },
                },
            },
        ],
    });
}

it('moves only the channel override key and keeps the user and guild key', () => {
    const plan = settings([[big('31'), muted], other]);
    assert.equal(plan.inserts.length, 1);
    const [row] = plan.inserts;
    assert.equal(row.rowKey, key);
    assert.equal(row.partitionKey, key);
    assert.deepEqual(row.rowData, {
        user_id: big('31'),
        guild_id: big('41'),
        version: 3,
        channel_overrides: {
            __fluxer_type: 'map',
            value: [[big('21'), muted], other],
        },
    });
});
it('leaves unrelated settings alone', () => {
    assert.deepEqual(settings([other]).deletes, []);
});
it('refuses a duplicate override destination', () => {
    assert.throws(
        () =>
            settings([
                [big('31'), muted],
                [big('21'), muted],
            ]),
        /override.*exists/
    );
});
it('refuses malformed override entries', () => {
    assert.throws(() => settings([['31', muted]]), /Invalid channel override/);
});
it('checks the stored settings key before moving an override', () => {
    assert.throws(() => settings([[big('31'), muted]], 'wrong'), /Rebuilt key/);
});
it('distinguishes duplicate source overrides from a destination conflict', () => {
    assert.throws(
        () =>
            settings([
                [big('31'), muted],
                [big('31'), muted],
            ]),
        /Multiple channel overrides for the old thread/
    );
});

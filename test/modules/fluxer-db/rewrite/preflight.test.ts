import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Sequelize } from 'sequelize';
import {
    STORAGE,
    UNMOVED_MESSAGE_TABLES,
} from '../../../../src/modules/fluxer-db/contract';
import {
    checkFluxerLayout,
    parseRewrite,
} from '../../../../src/modules/fluxer-db/rewrite/preflight';

it('defaults to planning and rejects unknown or ambiguous rewrite flags', () => {
    assert.deepEqual(parseRewrite([]), { mode: '--messages', apply: false });
    assert.deepEqual(parseRewrite(['--buckets', '--apply']), {
        mode: '--buckets',
        apply: true,
    });
    for (const flags of [
        ['--buckets'],
        ['--threads', '--buckets'],
        ['--apply', '--thread-files'],
        ['--apply', '--typo'],
        ['--apply', '--apply'],
    ])
        assert.throws(() => parseRewrite(flags));
});

it('pins every newer table that ID moves leave behind', () => {
    assert.deepEqual(UNMOVED_MESSAGE_TABLES, [
        'replies_by_referenced_message',
        'message_reaction_counts',
        'message_reaction_count_state',
        'message_reaction_emojis',
        'message_poll_votes',
        'message_poll_vote_counts',
        'message_poll_state',
        'poll_votes_by_user',
        'poll_expiries',
        'saved_message_items',
        'mention_fanouts',
        'mention_fanout_audience',
        'favorite_items',
    ]);
});

function database(names: string[] | Error) {
    const layout = {
        resolved: true,
        column_types: STORAGE.columns,
        primary_key: STORAGE.primaryKey,
    };
    return {
        async query(sql: string, { bind }: { bind: unknown[] }) {
            if (sql.includes('to_regclass')) return [layout];
            assert.match(sql, /unnest\(\$1::text\[\]\)/);
            const tables = bind[0];
            assert.ok(Array.isArray(tables));
            if (names instanceof Error) throw names;
            return names.filter((t) => tables.includes(t)).map((t) => ({ t }));
        },
    } as unknown as Sequelize;
}

it('refuses ID moves if the newer table query fails', async () => {
    const failure = new Error('Table check failed');
    await assert.rejects(
        checkFluxerLayout(database(failure), parseRewrite(['--apply'])),
        failure
    );
});

it('allows supported message rows', async () => {
    const db = database(['messages']);
    assert.equal(await checkFluxerLayout(db, parseRewrite(['--apply'])), null);
});

for (const flags of [['--apply'], ['--threads', '--apply']]) {
    it('blocks newer message records for ' + flags.join(' '), async () => {
        const db = database(['poll_expiries', 'mention_fanouts']);
        await assert.rejects(
            checkFluxerLayout(db, parseRewrite(flags)),
            /newer.*poll_expiries.*mention_fanouts.*2026\.1130\.3209/
        );
    });
}

for (const flags of [[], ['--threads'], ['--thread-files']]) {
    it(
        'warns without blocking ' + (flags[0] ?? 'message preview'),
        async () => {
            const db = database(['saved_message_items']);
            const warning = await checkFluxerLayout(db, parseRewrite(flags));
            assert.match(warning ?? '', /newer.*saved_message_items/);
        }
    );
}

it('allows bucket maintenance with newer message records', async () => {
    const db = database(['message_reaction_counts']);
    const options = parseRewrite(['--buckets', '--apply']);
    assert.equal(await checkFluxerLayout(db, options), null);
});

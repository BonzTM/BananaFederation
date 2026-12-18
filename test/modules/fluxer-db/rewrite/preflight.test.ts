import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseRewrite } from '../../../../src/modules/fluxer-db/rewrite/preflight';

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

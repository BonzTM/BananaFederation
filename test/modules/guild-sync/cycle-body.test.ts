import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { FindingType } from '../../../src/core/mapping/ops';
import { modules } from '../../support/platformFakes';
import { discordGuild } from './fixtures';
import { LINK, setup } from './harness';

const findings = (type: FindingType) => [
    { type, kind: 'channel', id: 'a', detail: type },
];

it('keeps diff, removal, ownership, post order and restore findings in order', async (t) => {
    const { load, replace } = modules(t);
    const guild = '../../src/modules/guild-sync/';
    replace(guild + 'diff', {
        diff: () => ({ ops: [], missing: [], findings: findings('drift') }),
    });
    replace(guild + 'guards', {
        ...load(guild + 'guards'),
        planRemovals: () => ({
            ops: [],
            findings: findings('removal-deferred'),
        }),
        enforceOwnership: () => ({
            kept: [],
            dropped: findings('dropped-by-ownership'),
        }),
    });
    replace(guild + '../threads', {
        ...load(guild + '../threads'),
        holdNewerPosts: () => ({ kept: [], findings: findings('skipped') }),
    });
    replace(guild + 'restoreCycle', {
        ...load(guild + 'restoreCycle'),
        planRestores: async () => ({
            restores: [],
            hold: null,
            findings: findings('restore-held'),
        }),
    });
    const { runCycle }: typeof import('../../../src/modules/guild-sync/cycle') =
        load(guild + 'cycle');
    const result = await runCycle(LINK, setup(discordGuild()).depsFor());
    assert.equal(result.status, 'planned');
    assert.deepEqual(
        result.plan.body.findings.map((f) => f.type),
        [
            'drift',
            'removal-deferred',
            'dropped-by-ownership',
            'skipped',
            'restore-held',
        ]
    );
});

it('uses the stored daily removal count in the delete budget', async () => {
    const s = setup(discordGuild());
    s.store.removalsSince = async () => 13;
    const { plan } = await s.cycle();
    assert.equal(
        plan.body.approvalReason,
        '13 removals today, over the daily budget of 10'
    );
});

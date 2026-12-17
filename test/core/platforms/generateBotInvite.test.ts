import assert from 'node:assert/strict';
import { it } from 'node:test';
import { modules } from '../../support/platformFakes';

for (const platform of ['Discord', 'Fluxer'] as const) {
    it(`${platform} encodes guild IDs as one invite parameter`, (t) => {
        const { replace, load } = modules(t);
        replace('../../src/core/config/env', {});
        const builders = load(
            '../../src/core/platforms/generateBotInvite'
        ) as typeof import('../../../src/core/platforms/generateBotInvite');
        const url = builders[`generate${platform}BotInviteLink`](
            '10',
            '20',
            '1&x=2'
        );
        assert.match(url, /&guild_id=1%26x%3D2&/);
        assert.equal(new URL(url).searchParams.has('x'), false);
    });
}

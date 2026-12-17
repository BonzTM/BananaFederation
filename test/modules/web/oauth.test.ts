import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    identityFrom,
    providerJson,
    tokenFrom,
} from '../../../src/modules/web/oauth/provider';

it('rejects malformed account and guild access data', () => {
    const user = { id: '123', username: 'example', avatar: null };
    const guild = { id: '456', name: 'test', permissions: '8', icon: null };
    assert.equal(
        identityFrom(user, [guild], 'https://example.org', 'png').guilds[0]
            .permissions,
        '8'
    );
    for (const permissions of [null, '-1', '0x8', 8, '18446744073709551616'])
        assert.throws(() =>
            identityFrom(user, [{ ...guild, permissions }], '', 'png')
        );
    assert.throws(() =>
        identityFrom({ ...user, avatar: '../a' }, [], '', 'png')
    );
    assert.throws(() => tokenFrom({ access_token: ' ' }));
});

it('bounds OAuth requests and withholds provider error bodies', async (t) => {
    const response = new Response('untrusted body', { status: 403 });
    t.mock.method(
        globalThis,
        'fetch',
        async (_url: string, opts: RequestInit) => {
            assert.equal(opts.redirect, 'error');
            assert.ok(opts.signal);
            return response;
        }
    );
    await assert.rejects(providerJson('https://example.org', {}), {
        message: 'OAuth provider returned HTTP 403',
    });
    assert.equal(response.bodyUsed, true);
});

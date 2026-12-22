import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { SessionOptions } from 'express-session';
import { modules } from '../../support/platformFakes';
import { sessionCookie } from '../../../src/modules/web/sessionPolicy';
import { createLimiter } from '../../../src/modules/web/middleware/rateLimit';
import {
    check,
    dashboard,
    dispatch,
    guildId,
    loginTime,
} from '../../support/dashboard';

const logout = 'POST /api/auth/logout';
for (const origin of [
    null,
    'https://local.test.example',
    'http://local.test',
    'https://local.test:9443',
    'not a URL',
    'null',
])
    check(logout, { origin }, 403, { error: 'Invalid request origin' });

check(logout, { origin: 'https://LOCAL.test:443' }, 204, '', [['destroy']]);
check('GET /api/auth/me', { origin: null, user: 'guest' }, 200, {
    discord: null,
    fluxer: null,
    isOwner: false,
});

const create = 'POST /api/guild-links';
const body = { discordGuildId: '11', fluxerGuildId: '22' };
const origin = 'https://other.test';
const denied = { error: 'Invalid request origin' };
check(create, { origin, body }, 403, denied);
check('DELETE /api/guild-links/' + guildId, { origin }, 403, denied);
check(
    create,
    { origin: 'https://local.test/', body },
    201,
    { guildLinkId: 'new' },
    [['createGuild', '11', '22']]
);

const minute = 60_000;
const active = loginTime - 479 * minute;
const expired = loginTime - 481 * minute;
const me = 'GET /api/auth/me';
const fluxer = { id: '2', username: 'F', avatarUrl: null };
check(me, { discordAt: active }, 200, {
    isOwner: false,
    discord: { id: '1', username: 'D', avatarUrl: null },
    fluxer,
});
const remaining = { discord: null, fluxer, isOwner: false };
check(me, { discordAt: expired }, 200, remaining);
check(me, { discordAt: null }, 200, remaining);
check('POST /api/guild-links', { discordAt: expired }, 401, {
    error: 'Must be logged in with both Discord and Fluxer',
});

it('requires Secure for HTTPS and uses auto for HTTP', () => {
    const cookie = sessionCookie(new URL('https://local.test'));
    assert.equal(cookie.secure, true);
    assert.equal(cookie.maxAge, 8 * 60 * minute);
    assert.equal(sessionCookie(new URL('http://localhost')).secure, 'auto');
});

it('passes the HTTPS cookie policy to express-session', async (t) => {
    const { replace, load } = modules(t);
    replace('../../src/core/config/env', {
        SESSION_SECRET: 'fixture',
        WEB_PUBLIC_URL: 'https://local.test',
    });
    replace('../../src/core/db/sequelize', {});
    class Store {
        async sync() {}
    }
    replace('connect-session-sequelize', () => Store);
    const options: SessionOptions[] = [];
    replace('express-session', (value: SessionOptions) => options.push(value));
    const { createSessionMiddleware } = load('../../src/modules/web/session');
    await createSessionMiddleware();
    assert.equal(options.length, 1);
    assert.equal(options[0].name, 'bananafederation.sid');
    assert.deepEqual(options[0].cookie, {
        secure: true,
        maxAge: 8 * 60 * minute,
        httpOnly: true,
        sameSite: 'lax',
    });
});

it('updates a restored cookie to the HTTPS policy', async (t) => {
    const cookie = { originalMaxAge: 30 * 24 * 60 * minute, secure: false };
    const app = await dashboard(t, () => loginTime, { cookie });
    assert.equal((await dispatch(app, me))[0], 200);
    assert.equal(cookie.originalMaxAge, 8 * 60 * minute);
    assert.equal(cookie.secure, true);
});

it('limits logins per address before reading the session', async (t) => {
    const onSession = t.mock.fn();
    const app = await dashboard(t, () => loginTime, { onSession });
    const login = 'GET /api/auth/discord/login';
    const first = { address: '192.0.2.1' };
    const second = { address: '192.0.2.2' };
    assert.equal((await dispatch(app, create, { origin, body }))[0], 403);
    assert.equal(onSession.mock.callCount(), 0);
    for (let i = 0; i < 20; i++)
        assert.equal((await dispatch(app, login, first))[0], 302);
    assert.equal(onSession.mock.callCount(), 20);
    assert.equal((await dispatch(app, login, first))[0], 429);
    assert.equal(onSession.mock.callCount(), 20);
    assert.equal((await dispatch(app, login, second))[0], 302);
    assert.equal(onSession.mock.callCount(), 21);
});

it('shares one OAuth window and resets after a minute', async (t) => {
    let now = loginTime;
    const app = await dashboard(t, () => now);
    const login = 'GET /api/auth/discord/login';
    for (let i = 0; i < 19; i++)
        assert.equal((await dispatch(app, login))[0], 302);
    const callback = 'GET /api/auth/fluxer/callback?state=bad';
    assert.equal((await dispatch(app, callback))[0], 400);
    now += 1500;
    assert.deepEqual(await dispatch(app, login), [
        429,
        { error: 'Too many requests' },
        undefined,
        '59',
    ]);
    assert.equal((await dispatch(app, me))[0], 200);
    now = loginTime + minute;
    assert.equal((await dispatch(app, login))[0], 302);
});

it('limits other API requests to 240 per minute', async (t) => {
    const app = await dashboard(t, () => loginTime);
    for (let i = 0; i < 240; i++)
        assert.equal((await dispatch(app, me))[0], 200);
    assert.equal((await dispatch(app, me))[0], 429);
});

it('isolates addresses and evicts the oldest after 10,000 keys', () => {
    const limit = createLimiter();
    for (let i = 0; i < 20; i++)
        assert.equal(limit('192.0.2.1', 0, 'oauth'), 0);
    assert.equal(limit('192.0.2.1', 0, 'oauth'), 60);
    for (let i = 0; i < 10_000; i++)
        assert.equal(limit('2001:db8::' + i.toString(16), 0, 'oauth'), 0);
    assert.equal(limit('192.0.2.1', 0, 'oauth'), 0);
});

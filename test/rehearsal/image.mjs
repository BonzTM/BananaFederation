// Run through test/rehearsal/image.sh with no network and a disposable /config.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

// The runtime image contains only the compiled CommonJS application.
const load = createRequire(import.meta.url);

assert.equal(process.getuid(), 1000);
assert.equal(process.cwd(), '/app');
assert.equal(process.env.BF_CONFIG_PATH, '/config');
assert.equal(process.env.NODE_ENV, 'production');
assert.equal(load('./package.json').name, 'bananafederation');
assert.equal(load('./package.json').version, process.env.APP_VERSION);
assert.equal(load('./package.json').license, 'GPL-3.0-only');
for (const file of ['LICENSE', 'PROVENANCE.md', 'dashboard/dist/logo.svg']) {
    assert.ok(existsSync(file));
}

Object.assign(process.env, {
    BF_DB_DIALECT: 'sqlite',
    BF_DISCORD_TOKEN: 'fixture',
    BF_FLUXER_TOKEN: 'fixture',
    BF_DISCORD_APP_ID: '111111111111111111',
    BF_FLUXER_APP_ID: '222222222222222222',
    BF_SESSION_SECRET: randomBytes(32).toString('hex'),
    BF_WEB_PUBLIC_URL: 'https://bridge.invalid',
    BF_WEB_TRUST_PROXY: 'loopback',
});

async function request(port, path, status = 200) {
    const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
        signal: AbortSignal.timeout(3000),
        redirect: 'manual',
        headers: { 'X-Forwarded-Proto': 'https' },
    });
    const text = await response.text();
    assert.equal(response.status, status, path);
    return { text, headers: response.headers };
}

async function dashboard() {
    const { createWebApp } = load('./dist/modules/web/app');
    const app = await createWebApp({ fluxerClientRef: { current: null } });
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const port = server.address().port;
        const home = await request(port, '');
        assert.match(home.text, /BananaFederation Dashboard/);
        assert.equal((await request(port, 'admin')).text, home.text);
        const me = await request(port, 'api/auth/me');
        assert.deepEqual(JSON.parse(me.text), {
            discord: null,
            fluxer: null,
            isOwner: false,
        });
        for (const platform of ['discord', 'fluxer']) {
            const { headers } = await request(
                port,
                `api/auth/${platform}/login`,
                302
            );
            const dest = new URL(headers.get('location'));
            assert.equal(
                dest.searchParams.get('redirect_uri'),
                `https://bridge.invalid/api/auth/${platform}/callback`
            );
            const cookie = headers.get('set-cookie');
            assert.ok(cookie?.startsWith('bananafederation.sid='));
            assert.ok(
                ['HttpOnly', 'Secure', 'SameSite=Lax'].every((flag) =>
                    cookie.includes(flag)
                )
            );
            await request(
                port,
                `api/auth/${platform}/callback?state=untrusted&code=test`,
                400
            );
        }
    } finally {
        await new Promise((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve()))
        );
    }
}

async function probes(db) {
    const Metrics = load('./dist/core/health/MetricsService').default;
    const { databaseAvailable } = load('./dist/core/health/RelayHealth');
    const metrics = new Metrics(9091);
    await request(9091, 'livez', 204);
    await request(9091, 'readyz', 503);
    await metrics.health.start({
        gateways: () => ({ discord: true, fluxer: true }),
        database: () => databaseAvailable(db),
    });
    await request(9091, 'readyz', 204);
    const { text } = await request(9091, 'metrics');
    assert.match(text, /^bananafederation_relay_ready 1$/m);
    assert.match(text, /^bananafederation_database_ready 1$/m);
}

async function verify() {
    const db = load('./dist/core/db/sequelize').default;
    try {
        const migrations = load('./dist/core/db/migrator');
        await migrations.initDatabase();
        await migrations.initDatabase();
        assert.deepEqual(await migrations.default.pending(), []);
        assert.ok(existsSync('/config/bananafederation.sqlite'));
        await dashboard();
        await probes(db);
    } finally {
        await db.close();
    }
}

// The metrics listener lasts for the life of the process.
verify().then(
    () => {
        console.log('Image, migrations, dashboard, cookies and probes passed');
        process.exit(0);
    },
    (error) => {
        console.error(
            'Offline image check failed',
            error.name,
            error.stack
                ?.split('\n')
                .filter((line) => line.startsWith('    at '))
                .slice(0, 3)
        );
        process.exit(1);
    }
);

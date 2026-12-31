import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseConfig } from '../../../src/core/config/config';
import { settings } from './settings';

const tokens = { BF_DISCORD_TOKEN: 'fake-d', BF_FLUXER_TOKEN: 'fake-f' };
const noFiles = () => assert.fail('unexpected file read');

it('parses the two-token minimum', () => {
    const result = parseConfig(tokens, noFiles);
    assert.ok(result.ok);
    assert.equal(result.config.RELAY_TYPING, false);
    assert.equal(result.config.COMMAND_PREFIX, '!b ');
    assert.equal(result.config.DB_DIALECT, 'postgres');
    assert.equal(result.config.MODULES.enabled, false);
    assert.equal(result.config.CATCH_UP.maxMessages, 100);
});

it('parses the full inventory without changing the supplied environment', () => {
    const id = '123456789012345678';
    const url = 'https://fake.invalid/';
    const env = Object.freeze({
        ...tokens,
        NODE_ENV: 'production',
        BF_CONFIG_PATH: '/fake',
        BF_COMMAND_PREFIX: '! ',
        BF_DISCORD_APP_ID: id,
        BF_FLUXER_APP_ID: id,
        BF_DISCORD_OWNER_ID: id,
        BF_FLUXER_OWNER_ID: id,
        BF_DISCORD_HEALTH_TOKEN: 'fake',
        BF_FLUXER_HEALTH_TOKEN: 'fake',
        BF_DISCORD_HEALTH_URL: url,
        BF_FLUXER_HEALTH_URL: url,
        BF_DB_DIALECT: 'postgres',
        BF_DB_NAME: 'fake',
        BF_DB_HOST: 'localhost',
        BF_DB_PASS: 'fake',
        BF_DB_USER: 'fake',
        BF_DB_PORT: '5432',
        BF_METRICS_PORT: '9091',
        BF_QUEUE_TTL_MS: '1',
        BF_FLUXER_GUILD_CACHE_LIMIT: '0',
        BF_FLUXER_CHANNEL_CACHE_LIMIT: '100',
        BF_DELETE_INVOCATION: 'true',
        BF_RELAY_TYPING: 'true',
        BF_DISABLE_MESSAGE_QUEUE: 'false',
        BF_FLUXER_AUTODISCOVERY_DOMAIN: 'https://fake.invalid',
        BF_FLUXER_BASE_URL: url,
        BF_FLUXER_API_URL: url,
        BF_FLUXER_MEDIA_URL: url,
        BF_FLUXER_INVITE_URL: url,
        BF_FLUXER_STATIC_CDN_URL: url,
        BF_ENABLE_WEB_DASHBOARD: 'yes',
        BF_WEB_PORT: '65535',
        BF_WEB_PUBLIC_URL: url,
        BF_WEB_TRUST_PROXY: 'loopback',
        BF_SESSION_SECRET: 'fake',
        BF_DISCORD_CLIENT_SECRET: 'fake',
        BF_FLUXER_CLIENT_SECRET: 'fake',
        GIT_COMMIT: 'abcd123',
        REPO_URL: url + 'a/b',
        BF_ADDONS_ENABLED: '1',
        BF_ADDON_GUILD_SYNC: 'yes',
        BF_ADDON_HISTORY: 'yes',
        BF_ADDON_IDENTITY: 'yes',
        BF_ADDON_ARCHIVE: 'yes',
        BF_ADDON_NAME_SYNC: 'yes',
        BF_ADDON_MESSAGE_OWNERSHIP: 'yes',
        BF_ADDON_AFK_MOVER: 'yes',
        BF_AFK_CHANNEL_ID: id,
        BF_AFK_TIMEOUT_MINUTES: '30',
        BF_AFK_EXCLUDE_CHANNELS: id,
        BF_AFK_DRY_RUN: 'no',
        BF_ADDONS_ALLOW_APPLY: 'no',
        BF_ADDONS_MODE: 'read-only',
        BF_ADDONS_EXCLUDE_CHANNELS: id,
        BF_ARCHIVE_RECONCILE_CHANNELS: id,
        BF_ADDONS_RESET_USER_ID: id,
        BF_HISTORY_INLINE_MAX: '9',
        BF_HISTORY_SEND_INTERVAL_MS: '0',
        BF_ARCHIVE_DIR: '/fake',
        BF_ARCHIVE_MIN_FREE_GB: '0',
        BF_FLUXER_DB_HOST: 'fake.invalid',
        BF_FLUXER_DB_NAME: 'fake',
        BF_FLUXER_DB_USER: 'fake',
        BF_FLUXER_DB_PORT: '1',
        BF_FLUXER_DB_PASS: 'fake',
        BF_RELAY_CATCH_UP: '1',
        BF_RELAY_CATCH_UP_MAX_AGE_HOURS: '168',
        BF_RELAY_CATCH_UP_MAX_MESSAGES: '1',
        ...Object.fromEntries(
            settings.filter((s) => s.fileFor).map((s) => [s.name, 'file'])
        ),
    });
    assert.deepEqual(
        Object.keys(env).sort(),
        settings.map((s) => s.name).sort()
    );
    const read = () => ' override\n';
    const result = parseConfig(env, read);
    assert.ok(result.ok);
    assert.equal(result.config.MODULES.fluxerDb?.password, 'override');
    assert.equal(result.config.FLUXER_HEALTH_URL, url + 'override');
    assert.equal(result.config.WEB_PORT, 65535);
    assert.deepEqual(parseConfig(env, read), result);
});

it('lists file failures before both tokens and includes independent and conditional errors', () => {
    const result = parseConfig(
        {
            BF_DB_PORT: '1e3',
            BF_METRICS_PORT: '0',
            BF_QUEUE_TTL_MS: '-1',
            BF_WEB_PUBLIC_URL: 'ftp://fake.invalid',
            BF_ADDONS_ENABLED: 'true',
            BF_ADDONS_MODE: 'apply',
            BF_ADDON_ARCHIVE: 'true',
            BF_ADDON_NAME_SYNC: 'true',
            BF_ENABLE_WEB_DASHBOARD: 'yes',
            BF_RELAY_CATCH_UP: 'maybe',
            BF_DISCORD_OWNER_ID: '12',
            BF_DB_PASS_FILE: 'missing',
        },
        () => {
            throw new Error('private');
        }
    );
    assert.ok(!result.ok);
    assert.deepEqual(
        result.problems.map((p) => p.match(/BF_\w+/)?.[0]),
        [
            'BF_DB_PASS_FILE',
            'BF_FLUXER_TOKEN',
            'BF_DISCORD_TOKEN',
            'BF_DISCORD_OWNER_ID',
            'BF_DB_PORT',
            'BF_METRICS_PORT',
            'BF_QUEUE_TTL_MS',
            'BF_WEB_PUBLIC_URL',
            'BF_ADDONS_MODE',
            'BF_RELAY_CATCH_UP',
            'BF_ADDON_ARCHIVE',
            'BF_ADDON_NAME_SYNC',
            'BF_SESSION_SECRET',
        ]
    );
});

it('keeps secrets, rejected input and file exceptions out of diagnostics', () => {
    const secret = 'private-fixture';
    const result = parseConfig(
        {
            ...tokens,
            BF_DB_PASS: secret,
            BF_FLUXER_HEALTH_TOKEN: secret,
            BF_FLUXER_HEALTH_URL: secret,
            BF_ADDONS_EXCLUDE_CHANNELS: secret,
            BF_FLUXER_TOKEN_FILE: '/fake/token',
            BF_DB_PASS_FILE: '/fake/password',
        },
        () => {
            throw new Error(secret);
        }
    );
    assert.ok(!result.ok);
    assert.equal(result.problems.length, 4);
    assert.ok(result.problems.every((message) => !message.includes(secret)));
});

it('requires an explicit scheme for Fluxer discovery', () => {
    const result = parseConfig(
        { ...tokens, BF_FLUXER_AUTODISCOVERY_DOMAIN: 'chat.example.com' },
        noFiles
    );
    assert.ok(!result.ok);
    assert.deepEqual(result.problems, [
        'BF_FLUXER_AUTODISCOVERY_DOMAIN requires a scheme. Add http:// or https://, for example https://chat.example.com.',
    ]);
});

it('uses the same defaults for whitespace-only numbers as for omitted numbers', () => {
    const env = {
        ...tokens,
        BF_ADDONS_ENABLED: 'true',
        BF_DB_DIALECT: 'postgres',
        BF_ADDON_NAME_SYNC: 'yes',
        BF_FLUXER_DB_HOST: 'fake.invalid',
        BF_FLUXER_DB_PASS: 'fake',
    };
    const numeric = settings.filter((row) =>
        row.contracts.some(
            (c) =>
                ['env', 'modules', 'catchUp'].includes(c.reader) &&
                ['number', 'integer'].includes(c.type)
        )
    );
    assert.equal(numeric.length, 13);
    const blank = Object.fromEntries(
        numeric.map(({ name }) => [name, ' \t\n'])
    );
    const defaults = parseConfig(env, noFiles);
    assert.ok(defaults.ok);
    assert.deepEqual(parseConfig({ ...env, ...blank }, noFiles), defaults);
});

it('accepts discovery URLs and API paths but rejects credentials, queries and fragments', () => {
    for (const value of [
        'https://api.example.com/v1',
        'https://chat.example.com/api',
        'http://fluxer_api:8080',
        'http://[::1]:3000',
        'https://example.com/path@name',
        'https://fake.invalid:8443/',
        'http://localhost:123',
    ])
        assert.ok(
            parseConfig(
                { ...tokens, BF_FLUXER_AUTODISCOVERY_DOMAIN: value },
                noFiles
            ).ok
        );
    for (const value of [
        'a/b',
        'https://user:password@fake.invalid/',
        'https://fake.invalid/api?key=value',
        'https://fake.invalid/api#fragment',

        'user@fake.invalid',
        'ftp://fake.invalid',
        'bad..host',
        '-bad',
        'foo:99999',
    ])
        assert.equal(
            parseConfig(
                { ...tokens, BF_FLUXER_AUTODISCOVERY_DOMAIN: value },
                noFiles
            ).ok,
            false,
            value
        );
});

it('accepts decimal integer forms and rejects nondecimal, fractional and unsafe numbers', () => {
    for (const value of [' 42 ', '+42', '0042', '\t+0042\n']) {
        const result = parseConfig({ ...tokens, BF_DB_PORT: value }, noFiles);
        assert.ok(result.ok, value);
        assert.equal(result.config.DB_PORT, 42);
    }
    for (const value of [
        '-1',
        '0',
        '65536',
        '1.5',
        '42.0',
        '1e3',
        '0xff',
        '+ 42',
        'Infinity',
        '9007199254740992',
    ]) {
        const result = parseConfig({ ...tokens, BF_DB_PORT: value }, noFiles);
        assert.ok(!result.ok, value);
        assert.deepEqual(result.problems, [
            'BF_DB_PORT must be a port from 1 to 65535',
        ]);
    }
});

it('accepts mixed case and rejects padding for every switch', () => {
    const env = {
        ...tokens,
        BF_ADDONS_ENABLED: 'true',
        BF_DB_DIALECT: 'postgres',
        BF_ADDON_IDENTITY: 'true',
        BF_ADDON_NAME_SYNC: 'true',
        BF_ADDON_AFK_MOVER: 'true',
        BF_AFK_CHANNEL_ID: '123456789012345678',
        BF_ARCHIVE_DIR: '/fake',
        BF_FLUXER_DB_HOST: 'fake.invalid',
        BF_FLUXER_DB_PASS: 'fake',
        BF_SESSION_SECRET: 'fake',
    };
    for (const { name, contracts } of settings) {
        const c = contracts.find((c) => c.type === 'boolean');
        if (!c) continue;
        const path = c.field.split('.');
        for (const value of ['TrUe', '1', 'YeS', 'FaLsE', '0', 'No']) {
            const result = parseConfig({ ...env, [name]: value }, noFiles);
            assert.ok(result.ok, name);
            const section: object =
                c.reader === 'env'
                    ? result.config
                    : c.reader === 'modules'
                      ? result.config.MODULES
                      : result.config.CATCH_UP;
            assert.equal(
                path.reduce((obj, key) => Reflect.get(obj, key), section),
                ['TrUe', '1', 'YeS'].includes(value),
                name
            );
            for (const padded of [' ' + value, value + ' ', ' ', '\t']) {
                const invalid = parseConfig(
                    { ...env, [name]: padded },
                    noFiles
                );
                assert.ok(!invalid.ok, name);
                assert.deepEqual(invalid.problems, [
                    name + ' is invalid (remove surrounding spaces)',
                ]);
            }
        }
    }
});

it('reports each unreadable token file once, with only its path and reason', () => {
    for (const [code, reason] of [
        ['ENOENT', 'not found'],
        ['EISDIR', 'is a directory'],
        ['EACCES', 'permission denied'],
        ['EPERM', 'permission denied'],
    ]) {
        const result = parseConfig(
            { BF_FLUXER_TOKEN_FILE: '/fake/token', BF_DISCORD_TOKEN: 'fake' },
            () => {
                throw Object.assign(new Error('sensitive content'), { code });
            }
        );
        assert.ok(!result.ok);
        assert.deepEqual(result.problems, [
            `Could not read BF_FLUXER_TOKEN_FILE at "/fake/token": ${reason}.`,
        ]);
    }
});

it('explains how to enable apply on each server', () => {
    const result = parseConfig(
        {
            ...tokens,
            BF_ADDONS_ENABLED: '1',
            BF_DB_DIALECT: 'postgres',
            BF_ADDONS_MODE: 'apply',
        },
        noFiles
    );
    assert.ok(!result.ok);
    assert.deepEqual(result.problems, [
        'BF_ADDONS_MODE=apply is not accepted from the environment. Set BF_ADDONS_ALLOW_APPLY=true, then switch apply on per server with the sync command.',
    ]);
});

it('requires identity and name sync for message ownership', () => {
    for (const missing of [
        'BF_ADDON_IDENTITY',
        'BF_ADDON_NAME_SYNC',
        'BF_FLUXER_DB_PASS',
    ]) {
        const result = parseConfig(
            {
                ...tokens,
                BF_ADDONS_ENABLED: 'yes',
                BF_ADDON_MESSAGE_OWNERSHIP: 'yes',
                BF_ADDON_NAME_SYNC: 'yes',
                BF_ADDON_IDENTITY: 'yes',
                BF_FLUXER_DB_HOST: 'fake.invalid',
                BF_FLUXER_DB_PASS: 'fake',
                [missing]: undefined,
            },
            noFiles
        );
        assert.ok(!result.ok);
        assert.match(result.problems.join(' '), new RegExp(missing));
    }
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { modules } from '../../support/platformFakes';
import { relayCommandPrefix } from '../../../src/core/commands/commandPrefix';
import { requireModulesConfig } from '../../../src/core/config/modules';
import { requireCatchUpConfig } from '../../../src/core/config/catchUp';
import { settings, type Contract, type Expected } from './settings';

const tokens = {
    BF_DISCORD_TOKEN: 'fake-discord',
    BF_FLUXER_TOKEN: 'fake-fluxer',
};
const enabled = { BF_ADDONS_ENABLED: 'yes', BF_DB_DIALECT: 'postgres' };
const exit = new Error('exit intercepted');

function isolate(t: TestContext) {
    const cache = modules(t);
    const cwd = process.cwd();
    const env = process.env;
    const dir = mkdtempSync(join(tmpdir(), 'bf-settings-'));
    t.after(() => {
        process.env = env;
        process.chdir(cwd);
        rmSync(dir, { recursive: true, force: true });
    });
    process.chdir(dir);
    const errors: string[] = [];
    t.mock.method(console, 'error', (message: string) => errors.push(message));
    let status: unknown;
    t.mock.method(process, 'exit', (code: unknown) => {
        status = code;
        throw exit;
    });
    function load(input: NodeJS.ProcessEnv) {
        process.env = { ...input };
        errors.length = 0;
        status = undefined;
        try {
            const config: typeof import('../../../src/core/config/env') =
                cache.load('../../src/core/config/env');
            assert.deepEqual(errors, []);
            return config;
        } catch (error) {
            if (error !== exit) throw error;
            assert.equal(errors.length, 1);
            return { error: errors[0], exit: status };
        }
    }
    return { cache, load };
}
type Load = ReturnType<typeof isolate>['load'];
function readBridge(
    load: Load,
    name: string,
    field: string,
    env: NodeJS.ProcessEnv
): unknown {
    const config = load(env);
    if ('error' in config) return config;
    if (name === 'BF_COMMAND_PREFIX')
        assert.equal(relayCommandPrefix(), config.COMMAND_PREFIX);
    return Reflect.get(config, field);
}
function readParsed(
    contract: Contract,
    env: NodeJS.ProcessEnv,
    expected: Expected
) {
    const catchUp = contract.reader === 'catchUp';
    const read = () =>
        catchUp ? requireCatchUpConfig(env) : requireModulesConfig(env);
    if (expected && typeof expected === 'object' && 'error' in expected) {
        const prefix = catchUp
            ? 'Invalid relay catch-up configuration: '
            : 'Invalid add-on configuration: ';
        assert.throws(read, {
            name: catchUp ? 'CatchUpConfigError' : 'AddonConfigError',
            message: prefix + expected.error,
        });
        return;
    }
    const result = read();
    const warning =
        expected && typeof expected === 'object' && 'warning' in expected;
    if ('warnings' in result)
        assert.deepEqual(result.warnings, warning ? [expected.warning] : []);
    const value = contract.field
        .split('.')
        .reduce((obj, key) => Reflect.get(obj, key), result);
    assert.deepEqual(value, warning ? undefined : expected);
}
function input(name: string, value: string | undefined, c: Contract) {
    const env: NodeJS.ProcessEnv = { ...tokens, ...enabled, ...c.context };
    if (value === undefined) delete env[name];
    else env[name] = value;
    return env;
}
for (const { name, contracts, fileFor } of settings) {
    for (const c of contracts) {
        if (!['env', 'modules', 'catchUp'].includes(c.reader)) continue;
        it(`${c.reader} reads ${name}`, (t) => {
            if (fileFor) return checkFile(t, fileFor, c);
            const sandbox = c.reader === 'env' ? isolate(t) : undefined;
            for (const [value, expected] of [
                [undefined, c.unset] as const,
                ...c.samples,
            ]) {
                const env = input(name, value, c);
                if (sandbox)
                    assert.deepEqual(
                        readBridge(sandbox.load, name, c.field, env),
                        expected,
                        String(value)
                    );
                else readParsed(c, env, expected);
            }
            if (!c.file && sandbox) {
                const env = input(name, undefined, c);
                env[name + '_FILE'] = 'missing';
                assert.deepEqual(
                    readBridge(sandbox.load, name, c.field, env),
                    c.unset
                );
            }
        });
    }
}
function checkFile(t: TestContext, name: string, c: Contract) {
    const { load } = isolate(t);
    const key = name + '_FILE';
    writeFileSync('file', '  fake-file \r\n');
    for (const [path, expected] of [
        [undefined, c.unset] as const,
        ...c.samples,
    ]) {
        const env: NodeJS.ProcessEnv = { ...tokens, ...c.context };
        if (path !== undefined) env[key] = path;
        const config = load(env);
        if ('error' in config) assert.deepEqual(config, expected);
        else assert.equal(process.env[name], expected);
    }
    checkFileContents(load, name, c.field);
}
function checkFileContents(load: Load, name: string, field: string) {
    const key = name + '_FILE';
    const env: NodeJS.ProcessEnv = { ...tokens, [key]: 'file' };
    delete env[name];
    const health = name.endsWith('HEALTH_TOKEN');
    if (health) env['BF_' + field] = 'https://fake.invalid/';
    const config = load(env);
    assert.ok(!('error' in config));
    if (name === 'BF_FLUXER_DB_PASS') {
        const parsed = requireModulesConfig({
            ...process.env,
            ...enabled,
            BF_ADDON_NAME_SYNC: 'yes',
            BF_FLUXER_DB_HOST: 'fake.invalid',
        });
        assert.equal(parsed.fluxerDb?.password, 'fake-file');
    } else
        assert.equal(
            Reflect.get(config, field),
            health ? 'https://fake.invalid/fake-file' : 'fake-file'
        );
    writeFileSync('file', ' \n');
    const blank = load({ ...env, [name]: 'fake-direct' });
    assert.equal(process.env[name], '');
    assert.equal(
        'error' in blank,
        Object.prototype.hasOwnProperty.call(tokens, name)
    );
}
it('loads .env before resolving files, preserving an existing direct value', (t) => {
    const { load } = isolate(t);
    writeFileSync(
        '.env',
        'BF_DISCORD_TOKEN=fake-dotenv\nBF_FLUXER_TOKEN_FILE=secret\nBF_COMMAND_PREFIX="!fake "\n'
    );
    writeFileSync('secret', 'fake-file\n');
    const config = load({ BF_DISCORD_TOKEN: 'fake-existing' });
    assert.ok(!('error' in config));
    assert.equal(config.DISCORD_TOKEN, 'fake-existing');
    assert.equal(config.FLUXER_TOKEN, 'fake-file');
    assert.equal(config.COMMAND_PREFIX, '!fake ');
    process.env.BF_COMMAND_PREFIX = 'new ';
    assert.equal(relayCommandPrefix(), 'new ');
    assert.equal(config.COMMAND_PREFIX, '!fake ');
});
it('derives endpoints and lets explicit URLs override them', (t) => {
    const { load } = isolate(t);
    for (const base of ['/', 'bad//', 'https://fake.invalid/']) {
        const config = load({
            ...tokens,
            BF_FLUXER_BASE_URL: base,
            BF_WEB_PORT: '123',
        });
        assert.ok(!('error' in config));
        assert.equal(config.WEB_PUBLIC_URL, 'http://localhost:123');
        const override = load({
            ...tokens,
            BF_FLUXER_BASE_URL: base,
            BF_FLUXER_API_URL: 'a',
            BF_FLUXER_MEDIA_URL: 'm',
            BF_FLUXER_STATIC_CDN_URL: 's',
            BF_FLUXER_INVITE_URL: 'i',
        });
        for (const [field, suffix] of Object.entries({
            API: 'api',
            MEDIA: 'media',
            STATIC_CDN: 'static',
            INVITE: 'invite',
        })) {
            const key = 'FLUXER_' + field + '_URL';
            assert.equal(
                Reflect.get(config, key),
                base === '/' ? null : base + suffix
            );
            assert.equal(Reflect.get(override, key), suffix[0]);
        }
    }
});
it('skips archive and database validation with add-ons off and ignores inactive connection fields', () => {
    const invalid = {
        BF_ARCHIVE_RECONCILE_CHANNELS: 'x',
        BF_ARCHIVE_MIN_FREE_GB: 'x',
        BF_FLUXER_DB_PORT: 'x',
    };
    assert.deepEqual(requireModulesConfig(invalid).warnings, []);
    const config = requireModulesConfig({
        ...enabled,
        BF_ARCHIVE_DIR: 'relative',
        BF_FLUXER_DB_PORT: 'x',
    });
    assert.equal(config.archiveDir, 'relative');
    assert.equal(config.fluxerDb, undefined);
    assert.deepEqual(
        requireCatchUpConfig({
            BF_RELAY_CATCH_UP: '0',
            BF_RELAY_CATCH_UP_MAX_AGE_HOURS: 'x',
            BF_RELAY_CATCH_UP_MAX_MESSAGES: '-1',
        }),
        { enabled: false, maxAgeMs: 86400000, maxMessages: 100 }
    );
});

it('checks the Fluxer token first and suppresses repository links without a revision', (t) => {
    const { load } = isolate(t);
    assert.deepEqual(load({}), {
        exit: 1,
        error: 'Error: BF_FLUXER_TOKEN or BF_FLUXER_TOKEN_FILE is not set in the environment variables.',
    });
    const config = load({ ...tokens, REPO_URL: 'https://fake.invalid/a/b' });
    assert.ok(!('error' in config));
    assert.equal(config.REPO_URL, null);
});

it('requires a session secret before setting up the dashboard store', async (t) => {
    const { cache, load } = isolate(t);
    load({ ...tokens, BF_ENABLE_WEB_DASHBOARD: '1' });
    cache.replace('../../src/core/db/sequelize', {});
    const session: typeof import('../../../src/modules/web/session') =
        cache.load('../../src/modules/web/session');
    await assert.rejects(session.createSessionMiddleware(), {
        message:
            'BF_SESSION_SECRET is not set — required to run the web dashboard.',
    });
});

it('passes process limits and the imported prefix to relay recovery before scheduling', (t) => {
    const { cache, load } = isolate(t);
    load({
        ...tokens,
        BF_COMMAND_PREFIX: 'fake ',
        BF_RELAY_CATCH_UP_MAX_MESSAGES: '7',
        BF_RELAY_CATCH_UP_MAX_AGE_HOURS: '3',
    });
    cache.replace('../../src/core/db/sequelize', {});
    const create = t.mock.fn(
        (options: { config: unknown; commandPrefix: string }) => options
    );
    cache.replace('../../src/modules/relay/catchUp/relayCatchUp', {
        createRelayCatchUp: create,
    });
    const runtime = cache.load('../../src/modules/relay/catchUp/runtime');
    const set = t.mock.fn();
    const configure = () =>
        runtime.configureCatchUp({}, { recoveryEnabled: { set } });
    configure();
    assert.deepEqual(set.mock.calls[0].arguments, [1]);
    const [options] = create.mock.calls[0].arguments;
    assert.deepEqual(options.config, {
        enabled: true,
        maxMessages: 7,
        maxAgeMs: 10800000,
    });
    assert.equal(options.commandPrefix, 'fake ');
    process.env.BF_RELAY_CATCH_UP = 'unknown';
    assert.throws(configure, /Invalid relay catch-up configuration/);
    assert.equal(create.mock.callCount(), 1);
});

it('reads the add-on switch from the process and requires PostgreSQL before startup', (t) => {
    const { cache, load } = isolate(t);
    load({ ...tokens, ...enabled, BF_ADDON_HISTORY: '1' });
    cache.replace('../../src/core/db/sequelize', {});
    for (const name of [
        'commands',
        'modules',
        'relayPayloads',
        'channelLinker',
        'threadPorts',
        'historyPorts',
        'identityPorts',
        'relayLookups',
    ])
        cache.replace('../../src/wiring/' + name, {});
    const runtime: typeof import('../../../src/wiring/moduleRuntime') =
        cache.load('../../src/wiring/moduleRuntime');
    assert.equal(runtime.configureModules().config.history, true);
    delete process.env.BF_DB_DIALECT;
    assert.throws(
        () => runtime.configureModules(),
        /BF_ADDONS_ENABLED needs BF_DB_DIALECT=postgres, got sqlite/
    );
});

it('ignores rewrite-only connection files in name sync', (t) => {
    const { load } = isolate(t);
    const env: NodeJS.ProcessEnv = {
        ...tokens,
        ...enabled,
        BF_ADDON_NAME_SYNC: '1',
        BF_FLUXER_DB_HOST: 'fake.invalid',
        BF_FLUXER_DB_PASS: 'fake-pass',
    };
    for (const key of ['HOST', 'NAME', 'USER', 'PORT'])
        env['BF_FLUXER_DB_' + key + '_FILE'] = 'missing';
    assert.ok(!('error' in load(env)));
    assert.deepEqual(requireModulesConfig(process.env).fluxerDb, {
        host: 'fake.invalid',
        database: 'fluxer',
        user: 'bananafederation_bridge',
        port: 5432,
        password: 'fake-pass',
    });
});

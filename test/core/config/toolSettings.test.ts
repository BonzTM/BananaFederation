import * as config from '../../../src/core/config/config';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { it } from 'node:test';
import ts from 'typescript';
import { parseRewrite } from '../../../src/modules/fluxer-db/rewrite/preflight';
import { snowflake } from '../../../src/modules/fluxer-db/keys';
import { settings, type Contract } from './settings';

// Execute the CommonJS entry points with a private process and an allowlist
// of imports. Await the completion value of each CLI's last promise chain.
function script(name: string) {
    const filename = require.resolve('../../../src/tools/' + name);
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.CommonJS,
        },
    });
    return new Script(outputText, { filename });
}
const review = script('reviewDatabase');
const programs = {
    historyRewrite: script('historyRewrite'),
    archiveVerify: script('archiveVerify'),
    queueReview: script('queueReview'),
};
const base: NodeJS.ProcessEnv = {
    BF_DB_DIALECT: 'postgres',
    BF_CONFIG_PATH: '/fake',
    BF_ARCHIVE_DIR: '/fake',
    BF_DB_NAME: 'fake-db',
    BF_DB_USER: 'fake-user',
    BF_DB_HOST: 'fake.invalid',
    BF_DB_PASS: 'fake-pass',
    BF_FLUXER_DB_NAME: 'fake-fluxer',
    BF_FLUXER_DB_USER: 'fake-bot',
    BF_FLUXER_DB_HOST: 'fake-f.invalid',
    BF_FLUXER_DB_PASS: 'fake-other',
    BF_FLUXER_APP_ID: '123456789012345678',
};
type Recorded = Record<string, unknown>;
function database(result: Recorded) {
    let count = 0;
    return class Database {
        constructor(
            name: string | { storage: string },
            user: string,
            password: string,
            options: { host: string; port: number }
        ) {
            if (typeof name !== 'string') {
                result.dialect = 'sqlite';
                result.BF_CONFIG_PATH = name.storage;
                return;
            }
            const prefix = count++ === 0 ? 'BF_DB_' : 'BF_FLUXER_DB_';
            result.dialect = 'postgres';
            result[prefix + 'NAME'] = name;
            result[prefix + 'USER'] = user;
            result[prefix + 'PASS'] = password;
            result[prefix + 'HOST'] = options.host;
            result[prefix + 'PORT'] = options.port;
        }
        async transaction(work: () => Promise<void>) {
            await work();
        }
        async close() {}
    };
}
function rewriteFakes(result: Recorded) {
    return {
        parseRewrite,
        otherSessions: async () => [],
        checkFluxerLayout: async () => {},
        snowflake,
        BridgeSource: class {
            async oldestNative() {
                return new Map();
            }
        },
        RewriteJob: class {
            constructor(options: { botUserId: string }) {
                result.BF_FLUXER_APP_ID = options.botUserId;
            }
            async run() {
                return {};
            }
        },
    };
}
function collaborators(result: Recorded, contents: string) {
    return new Map<string, unknown>([
        ['sequelize', { Sequelize: database(result) }],
        ['sqlite3', { OPEN_READONLY: 1 }],
        ['node:path', { join: (...parts: string[]) => parts.join('/') }],
        [
            'node:fs',
            {
                readFileSync: (path: string, encoding: string) => {
                    assert.equal(encoding, 'utf8');
                    if (path === 'missing') throw new Error('ENOENT');
                    assert.equal(path, 'file');
                    return contents;
                },
            },
        ],
        ['../modules/fluxer-db', rewriteFakes(result)],
        [
            '../modules/archive',
            {
                auditPrefix: () => null,
                ArchiveAuditStore: class {},
                verifyArchive: async (root: string) => {
                    result.root = root;
                    return { ok: true };
                },
            },
        ],
        [
            '../modules/relay',
            { reviewCursor: () => null, reviewPage: async () => ({}) },
        ],
    ]);
}
function sandbox(env: NodeJS.ProcessEnv, contents: string) {
    const result: Recorded = {};
    const imports = collaborators(result, contents);
    imports.set('../core/config/source', { environment: () => env });
    imports.set('../core/config/config', config);
    const main = {};
    const load = Object.assign(
        (key: string) => {
            assert.ok(imports.has(key), key);
            return imports.get(key);
        },
        { main }
    );
    const db: Partial<typeof import('../../../src/tools/reviewDatabase')> = {};
    review.runInNewContext({ exports: db, require: load });
    imports.set('./reviewDatabase', db);
    const process = {
        env,
        argv: ['node', 'tool'],
        exitCode: 0,
        exit(code: number) {
            this.exitCode = code;
        },
    };
    const console = {
        log: () => {},
        error: (message: string) => {
            result.error = message;
        },
    };
    return {
        result,
        db,
        context: {
            Error,
            module: main,
            exports: {},
            require: load,
            console,
            process,
        },
    };
}
async function observe(c: Contract, env: NodeJS.ProcessEnv, contents = '') {
    const { result, context, db } = sandbox(env, contents);
    if (c.reader === 'reviewDatabase') {
        assert.ok(db.openReviewDatabase);
        try {
            db.openReviewDatabase(env);
        } catch (error) {
            return { error: String(error).replace(/^Error: /, '') };
        }
    } else {
        assert.ok(
            c.reader === 'historyRewrite' || c.reader === 'archiveVerify'
        );
        await programs[c.reader].runInNewContext(context);
        if (context.process.exitCode)
            return { exit: context.process.exitCode, error: result.error };
    }
    assert.equal(result.error, undefined);
    return result[c.field];
}
function environment(name: string, value?: string) {
    const env = { ...base };
    if (name === 'BF_CONFIG_PATH') env.BF_DB_DIALECT = 'sqlite';
    if (value === undefined) delete env[name];
    else env[name] = value;
    return env;
}
async function fileCases(c: Contract, name: string, direct: string) {
    const env = environment(name, 'file');
    Object.assign(env, c.context);
    const expected = c.samples.find(([path]) => path === 'file')?.[1];
    assert.ok(expected);
    const value = String(expected);
    for (const [path, result] of [
        [undefined, c.unset] as const,
        ...c.samples,
    ]) {
        const input = { ...env };
        if (path === undefined) delete input[name];
        else input[name] = path;
        assert.deepEqual(await observe(c, input, ' ' + value + '\r\n'), result);
    }
    delete env[direct];
    assert.equal(await observe(c, env, value + '\n'), expected);
    if (direct.endsWith('_PORT')) {
        assert.equal(await observe(c, env, ' \n'), 5432);
        assert.deepEqual(await observe(c, env, ''), {
            error: direct + ' is not set',
            exit: 1,
        });
        return;
    }
    assert.deepEqual(
        await observe(c, env, ' \n'),
        c.reader === 'historyRewrite'
            ? { error: direct + ' is not set', exit: 1 }
            : { error: 'Missing password' }
    );
}
for (const { name, contracts, fileFor } of settings) {
    for (const c of contracts) {
        if (
            !['reviewDatabase', 'historyRewrite', 'archiveVerify'].includes(
                c.reader
            )
        )
            continue;
        it(`${c.reader} reads ${name}`, async () => {
            if (fileFor) return fileCases(c, name, fileFor);
            for (const [value, expected] of [
                [undefined, c.unset] as const,
                ...c.samples,
            ]) {
                const actual = await observe(c, environment(name, value));
                assert.deepEqual(
                    actual,
                    name === 'BF_CONFIG_PATH' && typeof expected === 'string'
                        ? expected + '/bananafederation.sqlite'
                        : expected,
                    String(value)
                );
            }
        });
    }
}
it('passes the queue review process settings through the review database guard', async () => {
    const { context, result } = sandbox({ ...base, BF_DB_PORT: '123' }, '');
    await programs.queueReview.runInNewContext(context);
    assert.equal(context.process.exitCode, 0);
    assert.equal(result.BF_DB_PORT, 123);
    assert.equal(result.BF_DB_NAME, 'fake-db');
});

it('skips the bot ID for buckets but requires it before thread connections', async () => {
    for (const mode of ['--buckets', '--threads', '--thread-files']) {
        const { context, result } = sandbox(
            environment('BF_FLUXER_APP_ID'),
            ''
        );
        context.process.argv.push(mode);
        const buckets = mode === '--buckets';
        if (buckets) context.process.argv.push('--apply');
        await programs.historyRewrite.runInNewContext(context);
        assert.equal(context.process.exitCode, buckets ? 0 : 1);
        assert.equal(
            result.error,
            buckets ? undefined : 'BF_FLUXER_APP_ID is not set'
        );
        assert.equal(result.BF_DB_NAME, buckets ? 'fake-db' : undefined);
    }
});

it('rejects missing queue settings with the CLI diagnostic', async () => {
    const { context, result } = sandbox({}, '');
    await programs.queueReview.runInNewContext(context);
    assert.equal(context.process.exitCode, 1);
    assert.equal(
        result.error,
        'Queue inspection failed. Check read-only access, schema and arguments [--preflight | [--threads] [--after UUID]].'
    );
});

it('checks rewrite settings in the original order for each mode', async () => {
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
        'BF_DB_NAME',
        'BF_DB_USER',
        'BF_DB_PASS',
        'BF_DB_HOST',
        'BF_FLUXER_DB_NAME',
        'BF_FLUXER_DB_USER',
        'BF_FLUXER_DB_PASS',
        'BF_FLUXER_DB_HOST',
        'BF_FLUXER_APP_ID',
    ]) {
        const { context, result } = sandbox(env, '');
        await programs.historyRewrite.runInNewContext(context);
        assert.equal(context.process.exitCode, 1);
        assert.equal(result.error, key + ' is not set');
        env[key] = base[key];
    }
    for (const mode of ['--threads', '--thread-files']) {
        const { context, result } = sandbox({}, '');
        context.process.argv.push(mode);
        await programs.historyRewrite.runInNewContext(context);
        assert.equal(context.process.exitCode, 1);
        assert.equal(result.error, 'BF_FLUXER_APP_ID is not set');
    }
});

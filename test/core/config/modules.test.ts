import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../../../src/core/config/config';
function parse(env: NodeJS.ProcessEnv) {
    return parseConfig(
        { BF_DISCORD_TOKEN: 'fake', BF_FLUXER_TOKEN: 'fake', ...env },
        () => assert.fail()
    );
}
import { SEND_INTERVAL_MS } from '../../../src/core/platforms/limits';

const ON = { BF_ADDONS_ENABLED: 'true', BF_DB_DIALECT: 'postgres' };

describe('add-on configuration', () => {
    it('defaults to everything off in dry-run', () => {
        const result = parse({});
        assert.ok(result.ok);
        assert.deepEqual(result.config.MODULES, {
            enabled: false,
            guildSync: false,
            history: false,
            identity: false,
            initialMode: 'dry-run',
            allowApply: false,
            excludedChannels: new Set(),
        });
    });

    it('keeps add-ons off when the master switch is off', () => {
        const result = parse({
            BF_ADDON_GUILD_SYNC: 'true',
            BF_ADDON_IDENTITY: 'true',
        });
        assert.ok(result.ok);
        assert.equal(result.config.MODULES.guildSync, false);
        assert.equal(result.config.MODULES.identity, false);
    });

    it('turns on only the add-ons that are switched on', () => {
        const result = parse({
            BF_ADDONS_ENABLED: 'yes',
            BF_DB_DIALECT: 'postgres',
            BF_ADDON_GUILD_SYNC: '1',
            BF_ADDON_HISTORY: 'false',
            BF_ADDONS_MODE: 'read-only',
        });
        assert.ok(result.ok);
        assert.equal(result.config.MODULES.guildSync, true);
        assert.equal(result.config.MODULES.history, false);
        assert.equal(result.config.MODULES.identity, false);
        assert.equal(result.config.MODULES.initialMode, 'read-only');
    });

    it('rejects an unknown boolean instead of reading it as false', () => {
        const result = parse({ BF_ADDONS_ENABLED: 'ture' });
        assert.equal(result.ok, false);
        assert.match(
            !result.ok ? result.problems.join() : '',
            /BF_ADDONS_ENABLED/
        );
    });

    it('rejects apply mode from the environment', () => {
        const result = parse({ ...ON, BF_ADDONS_MODE: 'apply' });
        assert.equal(result.ok, false);
        assert.match(
            !result.ok ? result.problems.join() : '',
            /BF_ADDONS_ALLOW_APPLY/
        );
    });

    it('allows apply only with its own switch and add-ons on', () => {
        const on = parse({
            BF_ADDONS_ENABLED: 'true',
            BF_DB_DIALECT: 'postgres',
            BF_ADDONS_ALLOW_APPLY: 'true',
        });
        assert.equal(on.ok && on.config.MODULES.allowApply, true);
        const addonsOff = parse({ BF_ADDONS_ALLOW_APPLY: 'true' });
        assert.equal(
            addonsOff.ok && addonsOff.config.MODULES.allowApply,
            false
        );
        assert.equal(
            parse({ ...ON, BF_ADDONS_ALLOW_APPLY: 'maybe' }).ok,
            false
        );
    });

    it('reads the excluded channel list and rejects a bad ID', () => {
        const result = parse({
            ...ON,
            BF_ADDONS_EXCLUDE_CHANNELS:
                '450000000000000002, 450000000000000001',
        });
        assert.deepEqual(
            result.ok && [...result.config.MODULES.excludedChannels],
            ['450000000000000002', '450000000000000001']
        );
        assert.equal(
            parse({
                ...ON,
                BF_ADDONS_EXCLUDE_CHANNELS: '#admins-only',
            }).ok,
            false
        );
    });

    it('leaves archive-thread mode off unless a count is set', () => {
        const unset = parse(ON);
        assert.equal(unset.ok && unset.config.MODULES.historyInlineMax, 0);
        const zero = parse({ ...ON, BF_HISTORY_INLINE_MAX: '0' });
        assert.equal(zero.ok && zero.config.MODULES.historyInlineMax, 0);
        const set = parse({
            ...ON,
            BF_HISTORY_INLINE_MAX: '10000',
        });
        assert.equal(set.ok && set.config.MODULES.historyInlineMax, 10000);
        for (const bad of ['-1', '1e4', 'lots', '99999999999']) {
            assert.equal(
                parse({ ...ON, BF_HISTORY_INLINE_MAX: bad }).ok,
                false,
                bad
            );
        }
    });

    it('waits the default send interval unless one is set', () => {
        const unset = parse(ON);
        assert.equal(
            unset.ok && unset.config.MODULES.historySendIntervalMs,
            SEND_INTERVAL_MS
        );
        const zero = parse({
            ...ON,
            BF_HISTORY_SEND_INTERVAL_MS: '0',
        });
        assert.equal(zero.ok && zero.config.MODULES.historySendIntervalMs, 0);
        const set = parse({
            ...ON,
            BF_HISTORY_SEND_INTERVAL_MS: '200',
        });
        assert.equal(set.ok && set.config.MODULES.historySendIntervalMs, 200);
        for (const bad of ['-1', '1.5', 'fast', '60001']) {
            assert.equal(
                parse({ ...ON, BF_HISTORY_SEND_INTERVAL_MS: bad }).ok,
                false,
                bad
            );
        }
    });

    it('rejects an unknown mode', () => {
        const result = parse({ ...ON, BF_ADDONS_MODE: 'yolo' });
        assert.equal(result.ok, false);
    });
});

describe('add-on configuration while add-ons are off', () => {
    const BAD = {
        BF_ADDON_HISTORY: 'maybe',
        BF_ADDONS_ALLOW_APPLY: 'sure',
        BF_ADDONS_MODE: 'apply',
        BF_ADDONS_EXCLUDE_CHANNELS: '#admins-only',
    };

    it('rejects all bad settings even while disabled', () => {
        const result = parse(BAD);
        assert.ok(!result.ok);
        for (const name of Object.keys(BAD))
            assert.ok(result.problems.join().includes(name), name);
    });

    it('still fails fast on the same settings while add-ons are on', () => {
        const result = parse({ ...ON, ...BAD });
        assert.equal(result.ok, false);
        assert.match(
            !result.ok ? result.problems.join() : '',
            /BF_ADDON_HISTORY/
        );
        assert.match(
            !result.ok ? result.problems.join() : '',
            /BF_ADDONS_MODE/
        );
    });

    it('fails fast on a bad master switch', () => {
        assert.equal(parse({ ...BAD, BF_ADDONS_ENABLED: 'maybe' }).ok, false);
    });
});

describe('add-on configuration database dialect', () => {
    it('allows add-ons on the PostgreSQL default', () => {
        const result = parse({ BF_ADDONS_ENABLED: 'true' });
        assert.equal(result.ok, true);
    });

    it('refuses add-ons on an explicit SQLite dialect', () => {
        const result = parse({
            BF_ADDONS_ENABLED: 'true',
            BF_DB_DIALECT: 'sqlite',
        });
        assert.equal(result.ok, false);
    });

    it('rejects SQLite while add-ons are off', () => {
        const result = parse({ BF_DB_DIALECT: 'sqlite' });
        assert.equal(result.ok, false);
    });

    it('accepts the exact value postgres', () => {
        const result = parse({
            BF_ADDONS_ENABLED: 'true',
            BF_DB_DIALECT: 'postgres',
        });
        assert.equal(result.ok, true);
    });

    it('refuses values the relay would not read as Postgres', () => {
        for (const value of ['Postgres', ' postgres', 'postgresql']) {
            const result = parse({
                BF_ADDONS_ENABLED: 'true',
                BF_DB_DIALECT: value,
            });
            assert.equal(result.ok, false, value);
        }
    });
});

describe('add-on configuration BF_ADDONS_RESET_USER_ID', () => {
    const config = (env: Record<string, string>) => {
        const result = parse({ ...ON, ...env });
        assert.ok(result.ok);
        return result.config.MODULES;
    };

    it('reads one Discord user ID', () => {
        const id = '200000000000000001';
        assert.equal(
            config({ BF_ADDONS_RESET_USER_ID: ` ${id} ` }).resetUserId,
            id
        );
    });

    it('leaves the reset off when unset or empty', () => {
        assert.equal(config({}).resetUserId, undefined);
        const empty = config({ BF_ADDONS_RESET_USER_ID: '' });
        assert.equal(empty.resetUserId, undefined);
    });

    it('rejects a malformed reset ID', () => {
        for (const value of [
            'abc',
            '123',
            '200000000000000001,2000000000000002',
        ]) {
            for (const env of [ON, {}]) {
                const result = parse({
                    ...env,
                    BF_ADDONS_RESET_USER_ID: value,
                });
                assert.ok(!result.ok);
                assert.match(result.problems.join(), /BF_ADDONS_RESET_USER_ID/);
            }
        }
    });
});
for (const [label, env] of [
    ['on', ON],
    ['off', {}],
] as const) {
    it('reports a bad history switch with add-ons ' + label, () => {
        const result = parse({ ...env, BF_ADDON_HISTORY: 'maybe' });
        assert.ok(!result.ok);
        assert.deepEqual(result.problems, [
            'BF_ADDON_HISTORY must be one of true, 1, yes, false, 0, no',
        ]);
    });
}

describe('archive settings', () => {
    it('requires an explicit bounded list of archive review IDs', () => {
        const id = '123456789012345678';
        const config = (value?: string) =>
            parse({ ...ON, BF_ARCHIVE_RECONCILE_CHANNELS: value });
        const off = config();
        assert.ok(off.ok);
        assert.equal(off.config.MODULES.archiveReviewChannels, undefined);
        const set = config(id + ', ' + id);
        assert.ok(set.ok);
        assert.deepEqual(
            set.config.MODULES.archiveReviewChannels,
            new Set([id])
        );
        assert.equal(config('*').ok, false);
        assert.equal(
            config(Array.from({ length: 51 }, (_, n) => id + n).join(',')).ok,
            false
        );
    });

    it('needs an absolute BF_ARCHIVE_DIR when the archive is on', () => {
        for (const dir of [undefined, '', 'archive']) {
            const result = parse({
                ...ON,
                BF_ADDON_ARCHIVE: 'true',
                BF_ARCHIVE_DIR: dir,
            });
            assert.equal(result.ok, false, String(dir));
            assert.match(
                !result.ok ? result.problems.join() : '',
                /BF_ARCHIVE_DIR/
            );
        }
    });

    it('reads the folder and the free-space reserve, defaulting to 20 GB', () => {
        const on = {
            ...ON,
            BF_ADDON_ARCHIVE: 'true',
            BF_ARCHIVE_DIR: '/data/archive',
        };
        const result = parse(on);
        assert.ok(result.ok);
        assert.equal(result.config.MODULES.archive, true);
        assert.equal(result.config.MODULES.archiveDir, '/data/archive');
        assert.equal(result.config.MODULES.archiveMinFreeGb, 20);
        const custom = parse({
            ...on,
            BF_ARCHIVE_MIN_FREE_GB: '50',
        });
        assert.ok(custom.ok);
        assert.equal(custom.config.MODULES.archiveMinFreeGb, 50);
    });

    it('rejects a reserve that is not a whole number', () => {
        for (const value of ['-1', '2.5', 'lots', '100001']) {
            const result = parse({
                ...ON,
                BF_ARCHIVE_MIN_FREE_GB: value,
            });
            assert.equal(result.ok, false, value);
        }
    });

    it('leaves the archive off by default without a folder', () => {
        const result = parse(ON);
        assert.ok(result.ok);
        assert.equal(result.config.MODULES.archive, false);
        assert.equal(result.config.MODULES.archiveDir, undefined);
    });
});

describe('name sync settings', () => {
    const on = {
        ...ON,
        BF_ADDON_NAME_SYNC: 'true',
        BF_FLUXER_DB_HOST: 'fluxer-postgres-1',
        BF_FLUXER_DB_PASS: 'secret',
    };

    it('needs the Fluxer database host and password', () => {
        for (const missing of ['BF_FLUXER_DB_HOST', 'BF_FLUXER_DB_PASS']) {
            const result = parse({ ...on, [missing]: '' });
            assert.equal(result.ok, false, missing);
            assert.match(
                !result.ok ? result.problems.join() : '',
                /BF_FLUXER_DB_HOST/
            );
        }
    });

    it('reads the connection, with defaults for port, database and role', () => {
        const result = parse(on);
        assert.ok(result.ok);
        assert.equal(result.config.MODULES.nameSync, true);
        assert.deepEqual(result.config.MODULES.fluxerDb, {
            host: 'fluxer-postgres-1',
            port: 5432,
            database: 'fluxer',
            user: 'bananafederation_bridge',
            password: 'secret',
        });
    });

    it('refuses a bad port, and asks nothing while name sync is off', () => {
        const bad = parse({ ...on, BF_FLUXER_DB_PORT: '70000' });
        assert.equal(bad.ok, false);
        const off = parse(ON);
        assert.ok(off.ok);
        assert.equal(off.config.MODULES.fluxerDb, undefined);
    });
});

describe('AFK mover settings', () => {
    const on = {
        ...ON,
        BF_ADDON_AFK_MOVER: 'true',
        BF_AFK_CHANNEL_ID: '450000000000000001',
    };

    it('is off by default and starts in its own dry run', () => {
        const off = parse(ON);
        assert.ok(off.ok);
        assert.equal(off.config.MODULES.afkMover, false);
        assert.equal(off.config.MODULES.afk, undefined);
        const result = parse(on);
        assert.ok(result.ok);
        assert.deepEqual(result.config.MODULES.afk, {
            channelId: '450000000000000001',
            timeoutMs: 15 * 60_000,
            excludedChannels: new Set(),
            dryRun: true,
        });
    });

    it('needs a channel, but only while it is on', () => {
        const missing = parse({ ...on, BF_AFK_CHANNEL_ID: '' });
        assert.ok(!missing.ok);
        assert.match(missing.problems.join(), /BF_AFK_CHANNEL_ID/);
        assert.equal(
            parse({ BF_ADDON_AFK_MOVER: 'true', BF_ADDONS_ENABLED: 'false' })
                .ok,
            true
        );
    });
});

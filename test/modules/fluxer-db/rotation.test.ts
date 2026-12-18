import { selected } from '../../../src/tools/rotationStore';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    generateToken,
    parseRotation,
    runRotation,
    type RotationPorts,
} from '../../../src/tools/webhookRotation';
import {
    rotationLayout,
    STORAGE,
} from '../../../src/modules/fluxer-db/contract';

const current = 'X'.repeat(64),
    next = 'y'.repeat(64),
    random = '3'.repeat(64);
const link = '00000000-0000-4000-8000-000000000005';
const row = {
    link,
    channel: '301',
    webhook: '201',
    guild: '101',
    current,
    pending: null,
};
const contract = {
    installer_version: 3,
    column_types: STORAGE.columns,
    primary_key: STORAGE.primaryKey,
    rotation_layout: rotationLayout,
    available: true,
    direct: false,
};
const api = 'https://fixture.invalid/api';
const apply = ['--all', '--apply'],
    recover = ['--all', '--recover'],
    check = [...apply, '--check-api'];

it('accepts one selector and rejects conflicting or malformed arguments', () => {
    for (const args of [
        ['--link', link],
        ['--webhook', '201'],
        ['--fluxer-channel', '301'],
        ['--all'],
    ])
        assert.deepEqual(parseRotation(args).selection, args);
    for (const args of [
        [],
        ['--link', 'bad'],
        ['--all', '--link', link],
        ['--fluxer-channel', '-1'],
        ['--all', '--check-api'],
        [...apply, '--apply'],
        ['--all', '--all'],
        ['--other'],
    ])
        assert.throws(() => parseRotation(args));
});

it('samples exactly four copies per symbol and rejects bytes 248 through 255', () => {
    const alphabet =
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const sample = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    for (let i = 0; i < 248; i++) {
        const result = generateToken(
            Buffer.concat([sample.subarray(248), Buffer.alloc(64, i)])
        );
        assert.ok(result === alphabet[i % 62].repeat(64));
    }
    assert.throws(() => generateToken(Buffer.alloc(256, 248)));
    assert.ok(/^[A-Za-z0-9]{64}$/.test(generateToken(randomBytes(256))));
});

function failure(code?: string) {
    return Object.assign(new Error(current), {
        parent: {
            code,
            detail: next,
            where: current,
            parameters: [next],
            sql: random,
            message: current,
        },
    });
}
type Scenario = {
    pending?: string;
    stored?: string;
    copies?: object[];
    remote?: string[];
    stop?: string;
    code?: string;
    status?: number[];
    wrongId?: boolean;
    missing?: Partial<typeof contract>;
};
type Event = (name: string) => void;
function fakeQuery(s: Scenario, event: Event): RotationPorts['query'] {
    return async (sql, bind) => {
        if (sql.includes('to_regclass'))
            return [{ present: s.stop !== 'no_history' }];
        if (sql.includes('WITH refs')) {
            event('read');
            if (s.stop === 'no_history')
                assert.ok(!sql.includes('addon_history_jobs'));
            return s.stop === 'empty'
                ? []
                : [
                      {
                          ...row,
                          guild: s.stop === 'orphan' ? null : row.guild,
                          current: s.stored ?? current,
                          pending: s.pending ?? null,
                      },
                      ...(s.copies ?? []),
                  ];
        }
        if (sql.includes('LOCK TABLE')) return [];
        assert.ok(bind[0] === row.webhook);
        const count = sql.includes('channel_links')
            ? 1 +
              (s.copies ?? []).filter((r) => 'link' in r && r.link !== null)
                  .length
            : (s.copies ?? []).filter((r) => 'link' in r && r.link === null)
                  .length;
        if (sql.startsWith('SELECT'))
            return [
                {
                    total: count,
                    matching: count,
                },
            ];
        if (sql.startsWith('INSERT')) event('stage');
        if (sql.startsWith('UPDATE')) {
            if (sql.includes('channel_links')) event('finish');
            return Array.from({ length: count }, () => ({ ok: 1 }));
        }
        if (sql.startsWith('DELETE')) event('delete');
        return s.stop === 'zero' ? [] : [{ ok: 1 }];
    };
}
function fakeFluxer(
    s: Scenario,
    event: Event,
    events: string[]
): RotationPorts['open'] {
    let opens = 0,
        index = 0;
    return () => {
        const fresh = opens++ > 0;
        return {
            close: async () => event('close'),
            async locked(_id, work) {
                if (fresh) event('wait');
                return work(this);
            },
            async rows<T extends object>(
                sql: string,
                bind: readonly unknown[]
            ) {
                if (sql.includes('storage_contract')) {
                    event('capability');
                    return [{ ...contract, ...s.missing }] as unknown as T[];
                }
                assert.ok(bind[2] === current && bind[3] === next);
                const phase = bind[4]
                    ? 'apply'
                    : events.includes('finish')
                      ? 'post'
                      : fresh
                        ? 'fresh'
                        : 'probe';
                event(phase);
                const outcome =
                    s.remote?.[index++] ??
                    (phase === 'probe'
                        ? 'would_rotate'
                        : phase === 'apply'
                          ? 'rotated'
                          : 'already');
                if (outcome.startsWith('!')) throw failure(outcome.slice(1));
                return [{ outcome }] as unknown as T[];
            },
        };
    };
}

function fake(s: Scenario) {
    const events: string[] = [],
        lines: string[] = [],
        urls: string[] = [];

    function event(name: string) {
        if (name === 'delete' && events.includes('finish')) return;
        if (name === 'delete') name = 'clear';
        events.push(name);
        if (name === s.stop) throw failure(s.code);
    }
    const ports: RotationPorts = {
        busy: async () => s.stop === 'busy',
        generate: () => (events.includes('finish') ? random : next),
        write: (line) => lines.push(line),
        query: fakeQuery(s, event),
        transaction: async (work) => work(fakeQuery(s, event)),
        open: fakeFluxer(s, event, events),
        get: async (url, init) => {
            event('http');
            assert.ok(
                init?.signal &&
                    init.redirect === 'error' &&
                    init.method === 'GET'
            );
            urls.push(String(url));
            return Response.json(
                { id: s.wrongId ? '202' : '201', token: next },
                { status: (s.status ?? [404, 404, 200])[urls.length - 1] }
            );
        },
    };
    return { ports, lines, events, urls };
}

async function exercise(s: Scenario, args: string[], expected: number) {
    const { ports, lines, events, urls } = fake(s);
    const exit = await runRotation(ports, parseRotation(args), api);
    const output = lines.join('\n');
    assert.ok(
        !/[a-zA-Z0-9]{64}/.test(output) &&
            ![current, next, random].some((t) => output.includes(t))
    );
    assert.equal(exit, expected);
    return {
        events: events
            .filter((e) => !['read', 'capability', 'close'].includes(e))
            .join(' '),
        output,
        urls,
    };
}

it('scans stdout and stderr on invalid arguments and unsafe configuration', async (t) => {
    const { runCli } = await import('../../../src/tools/rotateFluxerWebhook');
    const output: string[] = [];
    const capture = (...args: unknown[]) => {
        output.push(args.join(' '));
    };
    t.mock.method(console, 'log', capture);
    t.mock.method(console, 'error', capture);
    t.mock.method(console, 'debug', capture);
    for (const args of [['--link', next], check]) {
        assert.equal(
            await runCli(args, {
                BF_FLUXER_DB_HOST: 'fixture.invalid',
                BF_FLUXER_API_URL: current,
                BF_FLUXER_DB_PASS: random,
            }),
            1
        );
    }
    assert.ok(!/[A-Za-z0-9]{64}/.test(output.join(' ')));
    assert.ok(
        output.length === 2 &&
            output.every(
                (line) => line === '{"reason":"configuration_or_connection"}'
            )
    );
});

const cases: [string, Scenario, string[], number, string, string][] = [
    [
        'unconfirmed final status',
        { remote: ['would_rotate', 'rotated', 'would_rotate'] },
        apply,
        2,
        'probe stage apply finish post',
        'unexpected_probe',
    ],
    [
        'unexpected apply result',
        { remote: ['would_rotate', 'would_rotate', 'would_rotate'] },
        apply,
        2,
        'probe stage apply wait fresh clear',
        'unexpected_apply',
    ],
    [
        'unexpected recovery result',
        { pending: next, remote: ['rotated'] },
        recover,
        2,
        'wait fresh',
        'unexpected_probe',
    ],
    [
        'client timeout after commit',
        { remote: ['would_rotate', '!ETIMEDOUT', 'already'] },
        apply,
        0,
        'probe stage apply wait fresh finish post',
        'rotated',
    ],
    ['missing guild', { stop: 'orphan' }, apply, 2, '', 'missing_guild'],
    ['dry run', {}, ['--all'], 0, 'probe', 'would_rotate'],
    ['no selected links', { stop: 'empty' }, apply, 0, '', ''],
    ['other sessions', { stop: 'busy' }, apply, 1, '', 'other_sessions'],
    [
        'database unavailable',
        { stop: 'read' },
        apply,
        1,
        '',
        'database_failure',
    ],
    [
        'capability query failure',
        { stop: 'capability', code: '42501' },
        apply,
        1,
        '',
        '42501',
    ],
    [
        'missing function',
        { missing: { available: false } },
        apply,
        2,
        '',
        'rotation_unavailable',
    ],
    [
        'owner login',
        { missing: { direct: true } },
        apply,
        2,
        '',
        'rotation_unavailable',
    ],
    [
        'wrong layout',
        { missing: { rotation_layout: { ...rotationLayout, channels: [] } } },
        apply,
        2,
        '',
        'rotation_unavailable',
    ],
    ['invalid stored', { stored: 'short' }, ['--all'], 2, '', '"invalid":1'],
    ['already pending', { pending: next }, ['--all'], 2, '', '"pending":1'],
    [
        'probe refusal',
        { stop: 'probe', code: 'BF010' },
        apply,
        2,
        'probe',
        'BF010',
    ],
    [
        'unexpected first probe',
        { remote: ['already'] },
        apply,
        2,
        'probe',
        'unexpected_probe',
    ],
    [
        'stage failure',
        { stop: 'stage' },
        apply,
        2,
        'probe stage',
        'operation_failed',
    ],
    [
        'stage lost race',
        { stop: 'zero' },
        apply,
        2,
        'probe stage',
        'operation_failed',
    ],
    [
        'apply and confirm',
        {},
        apply,
        0,
        'probe stage apply finish post',
        'rotated',
    ],
    [
        'finish failure leaves pending',
        { stop: 'finish' },
        apply,
        2,
        'probe stage apply finish',
        'uncertain',
    ],
    [
        'old key returns',
        { stop: 'post', code: 'BF011' },
        apply,
        2,
        'probe stage apply finish post',
        'old_key_returned',
    ],
    [
        'lost final probe',
        { stop: 'post' },
        apply,
        2,
        'probe stage apply finish post',
        'unconfirmed',
    ],
    [
        'lost commit acknowledged by fresh probe',
        { stop: 'apply' },
        apply,
        0,
        'probe stage apply wait fresh finish post',
        'rotated',
    ],
    [
        'timeout before commit',
        { stop: 'apply', remote: ['would_rotate', 'would_rotate'] },
        apply,
        2,
        'probe stage apply wait fresh clear',
        'connection_lost',
    ],
    [
        'unknown leaves pending',
        { stop: 'apply', remote: ['would_rotate', '!BF011'] },
        apply,
        2,
        'probe stage apply wait fresh',
        'BF011',
    ],
    [
        'cleanup failure',
        { remote: ['would_rotate', '!BF010'], stop: 'clear' },
        apply,
        2,
        'probe stage apply clear',
        'uncertain',
    ],
    [
        'recover staged only',
        { pending: next, remote: ['would_rotate'] },
        recover,
        0,
        'wait fresh clear',
        'cleared',
    ],
    [
        'recover committed',
        { pending: next },
        recover,
        0,
        'wait fresh finish post',
        'rotated',
    ],
    [
        'recover uncertain',
        { pending: next, stop: 'fresh' },
        recover,
        2,
        'wait fresh',
        'uncertain',
    ],
    [
        'recover waiting for writer',
        { pending: next, stop: 'wait' },
        recover,
        2,
        'wait',
        'uncertain',
    ],
    [
        'recover invalid',
        { pending: current },
        recover,
        2,
        '',
        'invalid_candidate',
    ],
];
for (const code of [
    'BF010',
    'BF011',
    '55P03',
    '23502',
    '23503',
    '23505',
    '23514',
    '23P01',
    'P0001',
    '40001',
    '40P01',
    '42501',
    '42883',
])
    cases.push([
        'rollback ' + code,
        { stop: 'apply', code },
        apply,
        2,
        'probe stage apply clear',
        code,
    ]);
for (const [name, s, args, exit, sequence, reason] of cases) {
    it('scans output: ' + name, async () => {
        const { events, output } = await exercise(s, args, exit);
        assert.equal(events, sequence);
        assert.ok(output.includes(reason));
        if (!args.includes('--apply') && !args.includes('--recover'))
            assert.ok(output.includes('"history":0'));
    });
}

for (const [name, s] of Object.entries({
    success: {},
    mismatch: { status: [404, 401, 200] },
    live: { status: [200, 200, 200] },
    missing: { status: [404, 404, 404] },
    wrong: { wrongId: true },
    timeout: { stop: 'http' },
})) {
    it('scans API output: ' + name, async () => {
        const ok = name === 'success';
        const { urls, output, events } = await exercise(s, check, ok ? 0 : 2);
        assert.ok(output.includes(ok ? 'rotated' : 'api_failed'));
        assert.ok(
            events.includes('finish post http') && !events.includes('clear')
        );
        if (name !== 'timeout')
            assert.ok(
                urls.length === 3 &&
                    [current, random, next].every(
                        (value, i) => urls[i] === api + '/webhooks/201/' + value
                    )
            );
    });
}

for (const code of [
    '08000',
    '08001',
    '08003',
    '08004',
    '08006',
    '08007',
    '08P01',
    '08ZZZ',
    '57P01',
    '57014',
    'ETIMEDOUT',
    undefined,
]) {
    it('probes uncertain apply ' + String(code), async () => {
        const { events } = await exercise({ stop: 'apply', code }, apply, 0);
        assert.equal(events, 'probe stage apply wait fresh finish post');
    });
}
it('counts shared links and groups both stores before selection', async () => {
    const second = {
        ...row,
        link: '00000000-0000-4000-8000-000000000006',
        channel: '302',
    };
    const { output, events } = await exercise(
        { copies: [second, { ...row, link: null }] },
        ['--link', link],
        0
    );
    assert.equal(events, 'probe');
    assert.ok(
        output.includes('"sharedLinks":2') &&
            output.includes('"storage":"both"') &&
            output.includes('"history":1')
    );
});
it('refuses disagreeing credentials outside the selected channel', async () => {
    const { output, events } = await exercise(
        { copies: [{ ...row, link: null, channel: '303', current: random }] },
        ['--fluxer-channel', '301', '--apply'],
        2
    );
    assert.ok(output.includes('credential_conflict') && !events);
});
it('supports links without module migrations', async () => {
    await exercise({ stop: 'no_history' }, ['--webhook', '201', '--apply'], 0);
});
it('reports fixed installer action', async () => {
    const { output } = await exercise(
        { missing: { available: false } },
        apply,
        2
    );
    assert.ok(
        output.includes('"action"') && output.includes('-v webhook_rotation=on')
    );
});
it('rejects HTTP with a fixed reason', async (t) => {
    const { runCli } = await import('../../../src/tools/rotateFluxerWebhook');
    const lines: string[] = [];
    t.mock.method(console, 'error', (line: string) => lines.push(line));
    assert.equal(
        await runCli(check, {
            BF_FLUXER_DB_HOST: 'fixture.invalid',
            BF_FLUXER_DB_PASS: current,
            BF_FLUXER_API_URL: 'http://fixture.invalid/' + next,
        }),
        1
    );
    assert.ok(lines.length === 1 && lines[0] === '{"reason":"https_required"}');
});

it('applies one agreed token across multiple links and jobs', async () => {
    const { events, output } = await exercise(
        {
            copies: [
                { ...row, link: '00000000-0000-4000-8000-000000000006' },
                { ...row, link: null },
                { ...row, link: null },
            ],
        },
        apply,
        0
    );
    assert.equal(events, 'probe stage apply finish post');
    assert.ok(output.includes('"links":2,"jobs":2'));
});
it('filters a history-only webhook by its job target', async () => {
    const { events, output } = await exercise(
        { copies: [{ ...row, link: null, channel: '302', webhook: '202' }] },
        ['--fluxer-channel', '302'],
        0
    );
    assert.equal(events, 'probe');
    assert.ok(
        output.includes('"storage":"history"') &&
            output.includes('"webhook":"202"') &&
            !output.includes('"webhook":"201"')
    );
});
it('keeps pending on uncertain apply followed by a busy recovery lock', async () => {
    const { events, output } = await exercise(
        { remote: ['would_rotate', '!08006'], stop: 'wait', code: '55P03' },
        apply,
        2
    );
    assert.equal(events, 'probe stage apply wait');
    assert.ok(output.includes('uncertain') && output.includes('55P03'));
});

for (const flags of [[], ['--apply'], ['--recover']]) {
    for (const selector of [
        ['--all'],
        ['--link', link],
        ['--webhook', '201'],
        ['--fluxer-channel', '301'],
    ]) {
        const args = [...selector, ...flags];
        it('reports an empty selection for ' + args.join(' '), async () => {
            const { output, events } = await exercise(
                { stop: 'empty' },
                args,
                selector[0] === '--all' ? 0 : 2
            );
            assert.equal(events, '');
            assert.equal(output.split('\n').length, 1);
            assert.equal(JSON.parse(output).webhooks, 0);
        });
    }
}

it('recovers only webhooks with a rotation row', async () => {
    const { ports } = fake({
        pending: next,
        copies: [{ ...row, link: null, webhook: '202' }],
    });
    const hooks = await selected(ports.query, parseRotation(recover));
    assert.deepEqual(
        hooks.map((h) => h.webhook),
        ['201']
    );
});

it('documents rotation reasons and known database codes in one table', () => {
    const source = ['webhookRotation', 'rotateFluxerWebhook']
        .map((name) => readFileSync('src/tools/' + name + '.ts', 'utf8'))
        .join('\n');
    const codes = new Set(
        Array.from(
            source.matchAll(
                /(?:reason"?:\s*|\?\?\s*|api,\s*)['"]([a-z_]+)['"]|'([A-Z0-9]{5})'/g
            ),
            (m) => m[1] ?? m[2]
        )
    );
    const table =
        readFileSync('docs/operations.md', 'utf8')
            .split('## Rotate a Fluxer webhook token')[1]
            .split('\n## ')[0]
            .split('| Code | Meaning | What to do |')[1]
            ?.split('\n\n')[0] ?? '';
    const documented = new Set(
        Array.from(table.matchAll(/^\| `(\w+)` \|/gm), (m) => m[1])
    );
    assert.deepEqual(documented, codes);
});

it('drops both version 3 functions before running installer 2', () => {
    const rollback = readFileSync('docs/operations.md', 'utf8')
        .split('**For rollback,')[1]
        .split('~~~sh')[1]
        .split('~~~')[0];
    const install = rollback.indexOf('-f "$sql_dir/previous.sql"');
    assert.ok(install > 0);
    const cleanup = rollback.slice(0, install);
    assert.ok(
        cleanup.includes(
            'DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text,text,text[],boolean)'
        )
    );
    assert.ok(
        cleanup.includes(
            'DROP FUNCTION IF EXISTS bananafederation.rotate_webhook_token(text,text,text,text,boolean)'
        )
    );
});

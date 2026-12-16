import assert from 'node:assert/strict';
import { it } from 'node:test';
import { contentHash } from '../../src/history/format';
import { fluxerFilename } from '../../src/services/fluxerFiles';
import { scanArguments } from '../../src/relay-extras/copyReview/scan';
import {
    fluxerPageReader,
    fluxerReader,
} from '../../src/relay-extras/copyReview/client';
import { report } from '../../src/relay-extras/copyReview/report';
import {
    argumentsForReview,
    type Evidence,
    type ReadCopy,
    type Route,
    type Scope,
} from '../../src/relay-extras/copyReview/types';

const scope: Scope = {
    kind: 'channel',
    discord: '200',
    fluxer: '400',
    after: null,
};
const route: Route = {
    binding: null,
    guildLink: 'link',
    discordGuild: '100',
    fluxerGuild: '101',
    discordHook: '600',
    fluxerHook: '700',
};
const source = {
    id: '10',
    channel: '200',
    authorMatches: true,
    content: 'hello',
    attachments: [],
    type: 0,
    complex: false,
    stickers: false,
    webhook: null,
};
const evidence: Evidence = {
    sourceId: '10',
    destinationId: '810',
    delivery: 'mapped',
    protected: false,
    editedAfterImport: false,
    source,
    hook: '700',
    hash: null,
};
const copy = {
    id: '810',
    channel_id: '400',
    guild_id: '101',
    webhook_id: '700',
    content: 'hello',
    attachments: [],
};
const env = {
    BF_FLUXER_API_URL: 'https://bridge.invalid/api/',
    BF_FLUXER_TOKEN: 'fixture',
};
const none = async () => {};
const fetchOne = async (raw: unknown, e = evidence, s = scope) =>
    report(s, { route, entries: [e], next: null }, async () => ({
        status: 'found',
        message: raw,
    }));

it('requires explicit scope, valid snowflakes and a separate remote read flag', () => {
    const args = ['channel', '200', '400'];
    assert.deepEqual(argumentsForReview(args), { scope, fetchCopies: false });
    assert.deepEqual(
        argumentsForReview([...args, '--after', '42', '--fetch']),
        { scope: { ...scope, after: '42' }, fetchCopies: true }
    );
    for (const invalid of [
        [],
        ['bad', '200', '400'],
        ['thread', '0', '400'],
        ['history', '200', '../'],
        [...args, '--after', '-1'],
        [...args, '--apply'],
        [...args, '--fetch', '--fetch'],
    ])
        assert.throws(() => argumentsForReview(invalid));
});

it('requires explicit scans with a separate Fluxer cursor', () => {
    const pair = ['channel', '200', '400'];
    assert.deepEqual(scanArguments([...pair, '--fetch']), {
        scope,
        before: null,
    });
    assert.deepEqual(scanArguments([...pair, '--before', '810', '--fetch']), {
        scope,
        before: '810',
    });
    for (const args of [
        [],
        ['--apply'],
        ['--before', '0', '--fetch'],
        ['--after', '810', '--fetch'],
        ['--before', '810'],
        ['--fetch', '--fetch'],
    ])
        assert.throws(() => scanArguments([...pair, ...args]));
});

it('issues a bounded message list GET and treats a list 404 as unavailable', async () => {
    const calls: string[] = [];
    const read = fluxerPageReader(env, async (url, init) => {
        calls.push(String(url));
        assert.equal(init?.method, 'GET');
        assert.equal(init?.redirect, 'error');
        assert.ok(init?.signal instanceof AbortSignal);
        return Response.json({ code: 'UNKNOWN_MESSAGE' }, { status: 404 });
    });
    await assert.rejects(read('400', '../'));
    await assert.rejects(read('bad', null));
    assert.deepEqual(await read('400', null), { status: 'unavailable' });
    await read('400', '999');
    const list = 'https://bridge.invalid/api/v1/channels/400/messages?limit=25';
    assert.deepEqual(calls, [list, list + '&before=999']);
});

it('reads only a pinned HTTPS message endpoint and never follows redirects', async () => {
    const read = fluxerReader(env, async (url, init) => {
        assert.equal(
            String(url),
            'https://bridge.invalid/api/v1/channels/400/messages/810'
        );
        assert.equal(init?.method, 'GET');
        assert.equal(init?.body, undefined);
        assert.equal(init?.redirect, 'error');
        assert.equal(init?.cache, 'no-store');
        assert.ok(init?.signal instanceof AbortSignal);
        assert.ok(new Headers(init?.headers).has('Authorization'));
        return Response.json(copy);
    });
    const result = await report(
        scope,
        { route, entries: [evidence], next: '10' },
        read
    );
    assert.equal(result.findings, 0);
    assert.equal(result.next, '10');
    assert.doesNotMatch(
        JSON.stringify(result),
        /fixture|hello|https|Authorization/
    );
    for (const base of [
        '',
        'http://local',
        'https://x?a=1',
        'https://x#frag',
        'https://user@x',
    ])
        assert.throws(() => fluxerReader({ ...env, BF_FLUXER_API_URL: base }));
    assert.throws(() => fluxerReader({ ...env, BF_FLUXER_TOKEN: '' }));
    await assert.rejects(read('400', '../11', new AbortController().signal));
});

it('requires a specific Fluxer Unknown Message response before reporting missing', async () => {
    for (const [status, code, expected] of [
        [404, 'UNKNOWN_MESSAGE', 'missing'],
        [404, 'UNKNOWN_CHANNEL', 'unavailable'],
        [404, 'other', 'unavailable'],
        [403, 'UNKNOWN_MESSAGE', 'inaccessible'],
        [401, 'no', 'inaccessible'],
        [429, 'slow', 'throttled'],
        [502, 'error', 'failed'],
    ] as const) {
        const res = Response.json({ code, message: 'sensitive' }, { status });
        const read = fluxerReader(env, async () => res);
        const value = await read('400', '810', new AbortController().signal);
        assert.deepEqual(value, { status: expected });
        assert.equal(res.bodyUsed, true);
    }
});

it('rejects oversized, malformed and interrupted responses without leaking diagnostics', async () => {
    const failed = async () => {
        throw new Error('private signed URL');
    };
    for (const request of [
        failed,
        async () => new Response('{'),
        async () => new Response('x'.repeat(524289)),
        async () =>
            new Response('{}', { headers: { 'content-length': '999999' } }),
    ]) {
        const read = fluxerReader(env, request);
        assert.deepEqual(
            await read('400', '810', new AbortController().signal),
            { status: 'failed' }
        );
    }
});

it('compares normalized plain text and a stored rendered import independently', async () => {
    const changed = await fetchOne({ ...copy, content: 'new text' });
    assert.equal(changed.findings, 1);
    assert.match(JSON.stringify(changed), /plainDiffers/);
    const history: Scope = { ...scope, kind: 'history' };
    const sent = { ...evidence, hash: contentHash('rendered\r\ncopy') };
    const result = await fetchOne(
        { ...copy, content: ' rendered\ncopy ' },
        sent,
        history
    );
    assert.equal(result.findings, 0);
    assert.match(JSON.stringify(result), /renderMatch/);
    assert.match(
        JSON.stringify(await fetchOne(copy, sent, history)),
        /renderDiffers/
    );
    assert.match(
        JSON.stringify(await fetchOne(copy, evidence, history)),
        /noHash/
    );
    assert.doesNotMatch(JSON.stringify(result), /rendered|hello|[0-9a-f]{64}/);
});

it('does not call transformed content a stale edit', async () => {
    for (const fields of [
        { content: '<@1>' },
        { content: '<:wave:19>' },
        { complex: true },
        { type: 7 },
        { stickers: true },
    ]) {
        const result = await fetchOne(copy, {
            ...evidence,
            source: { ...source, ...fields },
        });
        assert.equal(result.findings, 1);
        assert.match(JSON.stringify(result), /inconclusive/);
    }
});

it('counts duplicate file metadata and accepts the actual send-side filename limit', async () => {
    const filename = 'long'.repeat(70) + '.png';
    const pair = [
        { filename, size: 10 },
        { filename, size: 11 },
    ];
    const src = { ...evidence, source: { ...source, attachments: pair } };
    const attachments = pair
        .map((f) => ({ ...f, filename: fluxerFilename(f.filename) }))
        .reverse();
    assert.equal((await fetchOne({ ...copy, attachments }, src)).findings, 0);
    const changed = await fetchOne(
        { ...copy, attachments: [attachments[0], attachments[0]] },
        src
    );
    assert.match(JSON.stringify(changed), /different/);
    const fallback = await fetchOne({ ...copy, content: 'fallback URL' }, src);
    assert.match(JSON.stringify(fallback), /fewer/);
    assert.match(JSON.stringify(fallback), /inconclusive/);
    assert.doesNotMatch(JSON.stringify(fallback), /long|fallback URL/);
});

it('refuses mismatched identities and malformed payloads', async () => {
    for (const fields of [
        { id: '900' },
        { guild_id: '999' },
        { channel_id: '999' },
        { content: 1 },
        { attachments: [{ size: -1 }] },
    ]) {
        const result = await fetchOne({ ...copy, ...fields });
        assert.equal(result.complete, false);
        assert.equal(result.entries[0].status, 'invalid');
    }
    const wrong = await fetchOne({ ...copy, webhook_id: '111' });
    assert.equal(wrong.entries[0].status, 'wrongWebhook');
    assert.equal(wrong.findings, 1);
});

it('does not fetch ambiguous, protected, reverse or unverifiable records', async () => {
    const entries: Evidence[] = [
        { ...evidence, protected: true },
        { ...evidence, source: { ...source, webhook: '600' } },
        { ...evidence, delivery: 'unknown' },
        { ...evidence, delivery: 'conflict' },
        { ...evidence, source: { ...source, channel: '100' } },
        { ...evidence, hook: null },
    ];
    const result = await report(
        scope,
        { route, entries, next: null },
        async () => assert.fail()
    );
    assert.equal(result.entries.length, entries.length);
    assert.equal(result.findings, entries.length);
    assert.doesNotMatch(JSON.stringify(result), /hello|700|600/);
});

it('stops at a failed read and resumes after the last conclusive lookup', async () => {
    const entries = [
        evidence,
        { ...evidence, sourceId: '11', source: null },
        { ...evidence, sourceId: '12', source: null },
    ];
    let calls = 0;
    const read: ReadCopy = async () =>
        ++calls === 1 ? { status: 'missing' } : { status: 'throttled' };
    const result = await report(
        scope,
        { route, entries, next: '12' },
        read,
        undefined,
        none
    );
    assert.equal(calls, 2);
    assert.equal(result.complete, false);
    assert.equal(result.next, '10');
    const cancelled = await report(
        scope,
        { route, entries, next: null },
        read,
        AbortSignal.abort()
    );
    assert.equal(cancelled.complete, false);
    assert.equal(cancelled.entries.length, 0);
    assert.equal(calls, 2);
});

it('inventory has no provider dependency or text assertions', async () => {
    const result = await report(scope, {
        route,
        entries: [evidence],
        next: null,
    });
    assert.equal(result.mode, 'inventory');
    assert.equal(result.findings, null);
    assert.equal(result.counts.inventoryOnly, 1);
    assert.equal(result.entries[0].status, 'inventoryOnly');
    assert.doesNotMatch(JSON.stringify(result), /hello|webhook_id/);
});

it('does not certify receipt-only deliveries or an absent Discord source', async () => {
    const receipt = await fetchOne(copy, { ...evidence, delivery: 'receipt' });
    assert.equal(receipt.counts.matches, 0);
    assert.equal(receipt.counts.unresolved, 1);
    const absent = await fetchOne(copy, { ...evidence, source: null });
    assert.equal(absent.counts.unresolved, 1);
    assert.match(JSON.stringify(absent), /noSource/);
});

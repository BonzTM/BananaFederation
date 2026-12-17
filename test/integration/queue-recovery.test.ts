import { MAX_ATTEMPTS } from '../../src/modules/relay/relayAttempt';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sequelize } from 'sequelize';
import { databaseAvailable } from '../../src/core/health/RelayHealth';
import type { Webhook as FluxerWebhook } from '@fluxerjs/core';
import { MessageType } from 'discord.js';
import { LINK } from '../modules/relay/fidelity-fakes';
import {
    nativeCopy,
    GONE,
    THROTTLED,
    scripted,
    CHANNEL_LINK,
    serviceWith,
} from '../modules/relay/fidelity-webhook';
import { before, beforeEach, after, test } from 'node:test';

const url = process.env.BF_TEST_POSTGRES_URL;
const DATABASE = 'bananafederation_test_queue';

async function prepareDatabase(base: string) {
    const admin = new Sequelize(base, { logging: false });
    try {
        await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
        await admin.query(`CREATE DATABASE ${DATABASE}`);
    } finally {
        await admin.close();
    }
    const parsed = new URL(base);
    Object.assign(process.env, {
        BF_DB_DIALECT: 'postgres',
        BF_DB_HOST: parsed.hostname,
        BF_DB_PORT: parsed.port || '5432',
        BF_DB_NAME: DATABASE,
        BF_DB_USER: decodeURIComponent(parsed.username),
        BF_DB_PASS: decodeURIComponent(parsed.password) || 'fixture',
        BF_DB_PASS_FILE: '',
    });
}

const it = url ? test : test.skip;
let dir: string;
let Queue: typeof import('../../src/modules/relay/MessageQueueService').default;
let Row: typeof import('../../src/core/db/models/QueuedMessageModel').QueuedMessageModel;
const direction = 'discord_to_fluxer';
const payload = { content: 'fixture', username: 'member', avatarURL: '' };
const channel = '00000000-0000-4000-8000-000000000001';
const copy = {
    direction: 'fluxer_to_discord',
    sourceMessageId: '12',
    channelLinkId: channel,
    payload,
} as const;

before(async () => {
    if (!url) return;
    dir = await mkdtemp(join(tmpdir(), 'queue-recovery-'));
    process.env.BF_CONFIG_PATH = dir;
    await prepareDatabase(url);
    process.env.BF_DISCORD_TOKEN = 'fixture';
    process.env.BF_FLUXER_TOKEN = 'fixture';
    Queue = (await import('../../src/modules/relay/MessageQueueService'))
        .default;
    Row = (await import('../../src/core/db/models/QueuedMessageModel'))
        .QueuedMessageModel;
    await Row.sync();
});
beforeEach(async () => {
    if (!url) return;
    await Row.destroy({ where: {} });
});
after(async () => {
    await Row?.sequelize?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
});

function destination(
    send: (content: string) => Promise<string>,
    failLink = false
) {
    const calls: string[] = [];
    let linked: unknown;
    const webhooks = {
        getDiscordWebhook: async () => ({}),
        sendMessageViaDiscordWebhook: async (
            _hook: unknown,
            data: typeof payload
        ) => {
            calls.push(data.content);
            return { messageId: await send(data.content) };
        },
    } as never;
    const links = {
        getChannelLinkById: async () => ({ id: channel, guildLinkId: 'g' }),
        getGuildLinkById: async () => ({
            discordGuildId: 'dg',
            fluxerGuildId: 'fg',
        }),
        getMessageLinkByFluxerMessageId: async () => linked,
        createMessageLink: async (record: unknown) => {
            if (failLink) {
                failLink = false;
                throw new Error('mapping offline');
            }
            linked = record;
        },
    } as never;
    return { webhooks, links, calls, linked: () => linked };
}

async function onlyRow() {
    const rows = await Row.findAll();
    assert.equal(rows.length, 1);
    return rows[0];
}

it('expires payloads, preserves unresolved receipts and cancels unsent work', async () => {
    const queue = new Queue(60000);
    await queue.enqueue(direction, channel, '1', payload);
    await queue.beforeChange(direction, '1', {} as never);
    assert.equal(await Row.count(), 0);
    await queue.enqueue(direction, channel, '2', payload);
    await queue.enqueue(direction, channel, '3', payload, '4');
    await Row.update(
        { createdAt: new Date(Date.now() - 120000) },
        { where: { direction } }
    );
    await Row.update({ uncertain: true }, { where: { sourceMessageId: '2' } });
    const lookups: string[] = [];
    const links = {
        getMessageLinkByDiscordMessageId: async (id: string) => {
            lookups.push(id);
            throw new Error('offline');
        },
    };
    await queue.drain({} as never, links as never);
    assert.deepEqual(lookups, ['3']);
    const [expired, receipt] = await Row.findAll({
        order: [['sourceMessageId', 'ASC']],
    });
    assert.equal(expired.lastError, 'Expired');
    assert.equal(expired.payload, '{}');
    assert.equal(expired.uncertain, false);
    assert.equal(receipt.deliveredMessageId, '4');
    assert.equal(receipt.payload, '{}');
    assert.equal(receipt.retryCount, 1);
});

it('retries a timeout after backoff and links the recovered copy', async () => {
    const queue = new Queue(60000);
    let offline = true;
    const { webhooks, links, calls, linked } = destination(async () => {
        if (offline) throw new Error('request timed out');
        return '19';
    });
    const start = Date.now();
    await queue.submit(copy, webhooks, links);
    const row = await onlyRow();
    assert.equal(row.uncertain, false);
    assert.equal(row.retryCount, 1);
    assert.ok(row.retryAfter && row.retryAfter.getTime() >= start + 30000);
    offline = false;
    await queue.drain(webhooks, links);
    assert.deepEqual(calls, ['fixture']);
    await row.update({ retryAfter: new Date(0) });
    await queue.drain(webhooks, links);
    assert.deepEqual(calls, ['fixture', 'fixture']);
    assert.ok(linked());
    assert.equal(await Row.count(), 0);
});

it('retries a failed send immediately when its destination recovers', async () => {
    const queue = new Queue(60000);
    let offline = true;
    const { webhooks, links, calls } = destination(async () => {
        if (offline) throw { status: 503 };
        return '19';
    });
    await queue.submit(copy, webhooks, links);
    offline = false;
    await queue.drain(webhooks, links, direction);
    assert.deepEqual(calls, ['fixture']);
    await queue.drain(webhooks, links, copy.direction);
    assert.deepEqual(calls, ['fixture', 'fixture']);
    assert.equal(await Row.count(), 0);
});

it('stops retrying server errors at the attempt limit', async () => {
    const queue = new Queue(60000);
    const { webhooks, links, calls } = destination(async () => {
        throw { status: 502 };
    });
    await queue.enqueue(copy.direction, channel, '12', payload);
    await (await onlyRow()).update({ retryCount: MAX_ATTEMPTS - 2 });
    await queue.drain(webhooks, links);
    const retry = await onlyRow();
    assert.ok(
        retry.retryAfter && retry.retryAfter.getTime() <= Date.now() + 30000
    );
    await retry.update({ retryAfter: new Date(0) });
    await queue.drain(webhooks, links);
    const row = await onlyRow();
    assert.equal(row.retryCount, MAX_ATTEMPTS);
    assert.equal(row.payload, '{}');
    assert.equal(row.uncertain, false);
    await row.update({ retryAfter: new Date(0) });
    await queue.drain(webhooks, links);
    assert.deepEqual(calls, ['fixture', 'fixture']);
});

it('applies edits and deletes to interrupted sends before the next drain', async () => {
    const queue = new Queue(60000);
    const { webhooks, links, calls } = destination(async () => '19');
    await queue.enqueue(copy.direction, channel, '12', payload);
    await queue.enqueue(copy.direction, channel, '13', payload);
    await Row.update({ uncertain: true }, { where: {} });
    await queue.beforeChange(copy.direction, '12', links, async () => ({
        ...payload,
        content: 'edited',
    }));
    await queue.beforeChange(copy.direction, '13', links);
    assert.equal((await onlyRow()).sourceMessageId, '12');
    await queue.drain(webhooks, links);
    assert.deepEqual(calls, ['edited']);
    assert.equal(await Row.count(), 0);
});

it('never posts if saving the reservation fails', async (t) => {
    const { webhooks, links, calls } = destination(async () => '19');
    t.mock.method(Row.prototype, 'save', async () => {
        throw new Error('write failed');
    });
    await assert.rejects(
        new Queue(60000).submit(copy, webhooks, links),
        /reserve delivery/
    );
    assert.deepEqual(calls, []);
    assert.equal(await Row.count(), 0);
});

it('links the delivered copy when both receipt writes fail', async (t) => {
    const { webhooks, links, calls, linked } = destination(async () => '19');
    t.mock.method(
        Row.prototype,
        'update',
        async function (this: InstanceType<typeof Row>, fields: object) {
            this.set(fields);
            throw new Error('write failed');
        }
    );
    t.mock.method(Row, 'update', async () => {
        throw new Error('database offline');
    });
    await new Queue(60000).submit(copy, webhooks, links);
    t.mock.restoreAll();
    assert.ok(linked());
    await new Queue(60000).drain(webhooks, links);
    assert.deepEqual(calls, ['fixture']);
    assert.equal(await Row.count(), 0);
});

it('repairs a receipt before a live change and serializes overlapping creates', async () => {
    const queue = new Queue(60000);
    const { webhooks, links, calls, linked } = destination(
        async () => '19',
        true
    );
    const submit = () => queue.submit(copy, webhooks, links);
    const [, , handled] = await Promise.all([
        submit(),
        submit(),
        queue.beforeChange(copy.direction, '12', links),
    ]);
    assert.equal(handled, false);
    assert.deepEqual(linked(), {
        discordMessageId: '19',
        fluxerMessageId: '12',
        channelLinkId: channel,
        guildLinkId: 'g',
    });
    await submit();
    assert.equal(await Row.count(), 0);
    assert.deepEqual(calls, ['fixture']);
});

it('retains a conflicting receipt for review', async () => {
    const queue = new Queue(60000);
    await queue.enqueue(copy.direction, channel, '12', payload, '19');
    const links = {
        getMessageLinkByFluxerMessageId: async () => ({
            channelLinkId: channel,
            discordMessageId: '20',
        }),
    } as never;
    await queue.drain({} as never, links);
    await assert.rejects(
        queue.beforeChange(copy.direction, '12', links),
        /Conflicting/
    );
    assert.equal((await onlyRow()).deliveredMessageId, '19');
});

it('honors retry guidance and drains only the latest edit after throttling', async () => {
    const queue = new Queue(60000);
    const start = Date.now();
    const { webhooks, links, calls } = destination(async (content) => {
        if (content === 'fixture') throw { status: 429, retryAfter: 90 };
        return '19';
    });
    await queue.submit(copy, webhooks, links);
    const row = await onlyRow();
    assert.ok(row.retryAfter && row.retryAfter.getTime() >= start + 90000);
    const edited = await queue.beforeChange(
        copy.direction,
        '12',
        links,
        async (guild) => {
            assert.equal(guild, 'dg');
            return { ...payload, content: 'edited' };
        }
    );
    assert.equal(edited, true);
    await queue.drain(webhooks, links, copy.direction);
    assert.deepEqual(calls, ['fixture']);
    await Row.update({ retryAfter: new Date(0) }, { where: {} });
    await queue.drain(webhooks, links);
    assert.deepEqual(calls, ['fixture', 'edited']);
    assert.equal(await Row.count(), 0);
});

it('discards a stale payload after an edit failure or permanent rejection', async () => {
    const queue = new Queue(60000);
    const { webhooks, links, calls } = destination(async () => {
        throw { status: 403 };
    });
    await queue.enqueue(copy.direction, channel, '12', payload);
    await assert.rejects(
        queue.beforeChange(copy.direction, '12', links, async () => {
            throw new Error('transform failed');
        }),
        /needs review/
    );
    assert.equal((await onlyRow()).payload, '{}');
    await queue.beforeChange(copy.direction, '12', links);
    await queue.submit(copy, webhooks, links);
    await queue.drain(webhooks, links);
    const row = await onlyRow();
    assert.equal(row.payload, '{}');
    assert.equal(row.lastError, 'Rejected');
    assert.deepEqual(calls, ['fixture']);
});

it('does not resurrect a payload when expiry overtakes an edit', async () => {
    const queue = new Queue(60000);
    const { webhooks, links, calls } = destination(async () => '19');
    await queue.enqueue(copy.direction, channel, '12', payload);
    await queue.beforeChange(copy.direction, '12', links, async () => {
        await Row.update(
            { createdAt: new Date(Date.now() - 120000) },
            { where: {} }
        );
        await queue.drain(webhooks, links);
        return { ...payload, content: 'edited' };
    });
    assert.equal((await onlyRow()).payload, '{}');
    assert.deepEqual(calls, []);
});

it('paginates a read-only inspection without loading user content or arbitrary errors', async () => {
    const { openReviewDatabase } =
        await import('../../src/tools/reviewDatabase');
    const { reviewPage, reviewCursor } =
        await import('../../src/modules/relay/queueReview');
    assert.throws(() => reviewCursor(['--apply']));
    assert.throws(() => reviewCursor(['--after', 'malformed']));
    assert.throws(() => openReviewDatabase({}), /Missing database setting/);
    const rows = Array.from({ length: 101 }, (_, i) => ({
        direction,
        channelLinkId: channel,
        sourceMessageId: String(i + 1),
        deliveredMessageId: i === 1 ? '32' : null,
        uncertain: i === 0,
        retryCount: i === 2 ? 20 : 0,
        payload: 'private fixture',
        lastError: 'private error',
    }));
    await Row.bulkCreate(rows);
    const reader = openReviewDatabase(process.env);
    try {
        const page = await reviewPage(reader, null);
        assert.equal(page.entries.length, 100);
        assert.ok(page.next);
        const end = await reviewPage(
            reader,
            reviewCursor(['--after', page.next])
        );
        assert.equal(end.entries.length, 1);
        assert.equal(end.next, null);
        const entries = [...page.entries, ...end.entries];
        assert.equal(new Set(entries.map((r) => r.id)).size, 101);
        assert.deepEqual(
            new Set(entries.map((r) => r.state)),
            new Set(['receipt', 'pending', 'terminal', 'in_flight'])
        );
        assert.doesNotMatch(
            JSON.stringify(entries),
            /private|payload|lastError/
        );
        await assert.rejects(
            reader.query('CREATE TABLE readonly_probe (id INTEGER)'),
            /read-only/i
        );
    } finally {
        await reader.close();
    }
});

it('applies a live edit to the destination restored from a receipt', async () => {
    const { applyEdit } =
        await import('../../src/modules/relay/messageRelay/applyEdit');
    const queue = new Queue(60000);
    const { links } = destination(async () => '19');
    const edits: unknown[] = [];
    const webhooks = {
        getDiscordWebhook: async () => ({}),
        editMessageViaDiscordWebhook: async (
            _hook: unknown,
            id: string,
            data: typeof payload
        ) => edits.push([id, data.content]),
    } as never;
    const edit = {
        direction: copy.direction,
        sourceId: '12',
        links,
        webhooks,
        queue,
        render: async (guild: string) => ({
            ...payload,
            content: 'new-' + guild,
        }),
    };
    await queue.enqueue(copy.direction, channel, '12', payload, '19');
    await applyEdit(edit);
    assert.deepEqual(edits, [['19', 'new-dg']]);
    assert.equal(await Row.count(), 0);
});

it('queues a malformed receipt for retry and refuses to send an invalid payload', async () => {
    const queue = new Queue(60000);
    const { webhooks, links, calls } = destination(async () => 'invalid');
    await queue.submit(copy, webhooks, links);
    assert.equal((await onlyRow()).retryCount, 1);
    await Row.create({
        direction: copy.direction,
        channelLinkId: channel,
        sourceMessageId: '45',
        payload: 'invalid',
    });
    await queue.drain(webhooks, links);
    const bad = await Row.findOne({ where: { sourceMessageId: '45' } });
    assert.equal(bad?.payload, '{}');
    assert.equal(bad?.retryCount, 20);
    assert.deepEqual(calls, ['fixture']);
});

it('does not retry a rejected webhook lookup', async () => {
    const queue = new Queue(60000);
    const { links } = destination(async () => '19');
    let calls = 0;
    const webhooks = {
        getDiscordWebhook: async () => {
            calls++;
            throw { status: 403 };
        },
    } as never;
    await queue.submit(copy, webhooks, links);
    await queue.drain(webhooks, links);
    assert.equal(calls, 1);
    assert.equal((await onlyRow()).payload, '{}');
});

it('detects unavailable tables and read-only connections without a probe write', async () => {
    const db = Row.sequelize;
    assert.ok(db);
    await assert.rejects(databaseAvailable(db), /message_links/);
    await db.query('CREATE TABLE message_links (id text)');
    assert.equal(await databaseAvailable(db), true);
    const { openReviewDatabase } =
        await import('../../src/tools/reviewDatabase');
    const reader = openReviewDatabase(process.env);
    try {
        assert.equal(await databaseAvailable(reader), false);
    } finally {
        await reader.close();
    }
});
async function relayQueueing(webhook: FluxerWebhook) {
    const { default: Relay } =
        await import('../../src/modules/relay/messageRelay/DiscordToFluxerMessageRelay');

    const deps = {
        linkService: {
            getChannelLinkByDiscordChannelId: async () => CHANNEL_LINK,
            getGuildLinkById: async () => LINK,
            getChannelLinkById: async () => CHANNEL_LINK,
            getMessageLinkByDiscordMessageId: async () => null,
            createMessageLink: async () => undefined,
        },
        webhookService: await serviceWith(webhook),
        messageTransformer: { transformMessage: async () => nativeCopy() },
        queueService: new Queue(60000),
        fluxerEntityResolver: { fetchEmojis: async () => [] },
    };
    const relay = new Relay(
        deps as unknown as ConstructorParameters<typeof Relay>[0]
    );
    await relay.relayMessage(relayed as never);
    const entry = await Row.findOne({
        where: { sourceMessageId: relayed.id },
    });
    assert.ok(entry);
    const stored = JSON.parse(entry.payload);
    await entry.destroy();
    return stored;
}

const relayed = { id: 'd1', channelId: '121', type: MessageType.Default };

it('queues a throttled copy without the reply Fluxer rejected', async () => {
    const { webhook } = scripted([GONE(), THROTTLED()]);
    const stored = await relayQueueing(webhook);
    assert.equal(stored.fidelity?.replyTo, undefined);
    assert.equal(stored.embeds[0].description, 'original');
    assert.deepEqual(stored.fidelity.stickerIds, ['241']);
});

it('retains extended relay fields on an explicit throttle', async () => {
    const stored = await relayQueueing(scripted([THROTTLED()]).webhook);
    assert.deepEqual(stored.fidelity, nativeCopy().fidelity);
});

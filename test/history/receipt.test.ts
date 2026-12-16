import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    UpstreamBridge,
    type UpstreamServices,
} from '../../src/guild-sync/upstreamBridge';
import WebhookEmbed from '../../src/services/WebhookEmbed';
import { contentHash } from '../../src/history/format';
import { FLUXER_MAX_FILE_BYTES } from '../../src/services/fluxerFiles';
import { loadWebhookService } from '../relay-extras/fidelity-fakes';

const target = {
    destination: '400',
    threadId: '400',
    webhook: { id: '700', token: 'fixture' },
};
const payload = { username: 'test', content: 'original', avatarURL: '' };
const response = {
    id: '810',
    channel_id: '400',
    webhook_id: '700',
    content: 'original',
};

async function sender(
    post: (
        route: string,
        options: { body: { content: string; allowed_mentions: unknown } }
    ) => Promise<unknown>
) {
    const Service = await loadWebhookService();
    const client = {
        rest: { post },
        isReady: () => true,
        getOrCreateUser: () => ({}),
    };
    return new UpstreamBridge({
        webhookService: new Service(),
        fluxerClientRef: { current: client },
    } as unknown as UpstreamServices);
}

it('hashes the exact quiet webhook body after file preparation', async () => {
    let text = '';
    const bridge = await sender(async (route, { body }) => {
        assert.match(route, /thread_id=400/);
        assert.deepEqual(body.allowed_mentions, { parse: [] });
        text = body.content;
        return response;
    });
    const receipt = await bridge.sendCopy(target, {
        ...payload,
        attachments: [
            {
                name: 'sample.png',
                url: 'https://fixture.invalid/file',
                size: FLUXER_MAX_FILE_BYTES + 1,
            },
        ],
    });
    assert.match(text, /too large to copy/);
    assert.deepEqual(receipt, { messageId: '810', hash: contentHash(text) });
});

it('rejects invalid, cross-channel and foreign webhook receipts without another POST', async () => {
    for (const change of [
        { id: '0' },
        { channel_id: '401' },
        { webhook_id: '701' },
        { webhook_id: null },
    ]) {
        let calls = 0;
        const bridge = await sender(async () => {
            calls++;
            return { ...response, ...change };
        });
        await assert.rejects(
            bridge.sendCopy(target, payload),
            /Invalid history receipt/
        );
        assert.equal(calls, 1);
    }
});

it('rejects an inconsistent route before sending and never retries an ambiguous POST', async () => {
    let calls = 0;
    const bridge = await sender(async () => {
        calls++;
        throw Object.assign(new Error('unavailable'), { statusCode: 503 });
    });
    await assert.rejects(
        bridge.sendCopy({ ...target, destination: '401' }, payload),
        /Invalid history destination/
    );
    assert.equal(calls, 0);
    await assert.rejects(
        bridge.sendCopy(target, {
            ...payload,
            embeds: [new WebhookEmbed({ title: 'test' })],
        })
    );
    assert.equal(calls, 1);
});

import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    RelayPayloads,
    type RelayServices,
} from '../../src/wiring/relayPayloads';
import { RelayHistoryPorts } from '../../src/wiring/historyPorts';
import WebhookEmbed from '../../src/modules/relay/WebhookEmbed';
import { contentHash } from '../../src/modules/history/format';
import { FLUXER_MAX_FILE_BYTES } from '../../src/modules/relay/fluxerFiles';
import { loadWebhookService } from '../modules/relay/fidelity-fakes';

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
    return new RelayHistoryPorts(
        new RelayPayloads({
            fidelityRef: { current: null },
            webhookService: new Service(),
            fluxerClientRef: { current: client },
        } as unknown as RelayServices)
    );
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

it('records the message ID without optional route metadata', async () => {
    for (const data of [{ id: '810' }, { ...response, webhook_id: null }]) {
        const bridge = await sender(async () => data);
        assert.equal((await bridge.sendCopy(target, payload)).messageId, '810');
    }
});

it('rejects invalid, cross-channel and foreign webhook receipts without another POST', async () => {
    for (const change of [
        { id: '0' },
        { channel_id: '401' },
        { webhook_id: '701' },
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

it('rejects an inconsistent route before sending and bounds 503 retries for embeds', async () => {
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
    assert.equal(calls, 3);
});

it('scans the destination newest first and rejects an unrelated page', async () => {
    let page = [response, { ...response, id: '811' }];
    const bridge = new RelayHistoryPorts(
        new RelayPayloads({
            fidelityRef: { current: null },
            fluxerClientRef: {
                current: {
                    isReady: () => true,
                    rest: {
                        get: async (route: string) => {
                            assert.match(
                                route,
                                /channels\/400\/messages\?limit=100$/
                            );
                            return page;
                        },
                    },
                },
            },
        } as unknown as RelayServices)
    );
    const recent = await bridge.recentFluxerMessages('400', 100);
    assert.deepEqual(
        recent.map((m) => m.id),
        ['811', '810']
    );
    page = [{ ...response, channel_id: '401' }];
    await assert.rejects(
        bridge.recentFluxerMessages('400', 100),
        /Invalid history message/
    );
});

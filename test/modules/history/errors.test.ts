import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    MessageError,
    errorDetail,
    skipReason,
    closedThreadCode,
    isTargetError,
    isTransient,
    isUnknownWebhook,
    isUploadError,
} from '../../../src/modules/history/errors';
import {
    WaitThrottle,
    WAIT_POLL_MS,
    importLinks,
} from '../../../src/modules/history/module';
import type { HistoryImporter } from '../../../src/modules/history/importer';
import { createRecordingLogger } from '../../support/fakes';

const withFields = (message: string, extra: Record<string, unknown>) =>
    Object.assign(new Error(message), extra);

describe('error classes', () => {
    it('treats rate limits, server errors, timeouts and a cold gateway as temporary', () => {
        for (const error of [
            withFields('Too Many Requests', { statusCode: 429 }),
            withFields('Bad Gateway', { status: 502 }),
            withFields('read', { code: 'ECONNRESET' }),
            withFields('aborted', { name: 'AbortError' }),
            new Error('Fluxer gateway is not ready'),
            withFields('fetch failed', {
                cause: withFields('x', { code: 'UND_ERR_SOCKET' }),
            }),
            new MessageError('1', withFields('x', { statusCode: 503 })),
        ]) {
            assert.equal(isTransient(error), true, String(error));
        }
    });

    it('treats validation and permission errors as lasting', () => {
        assert.equal(
            isTransient(withFields('Invalid', { status: 400 })),
            false
        );
        assert.equal(
            isTransient(withFields('Missing', { statusCode: 403 })),
            false
        );
        assert.equal(isTransient(new Error('Unknown Channel')), false);
    });

    it('recognises upload refusals only', () => {
        assert.equal(
            isUploadError(withFields('big', { statusCode: 413 })),
            true
        );
        assert.equal(
            isUploadError(withFields('x', { code: 'FILE_SIZE_TOO_LARGE' })),
            true
        );
        assert.equal(
            isUploadError(
                withFields('x', {
                    statusCode: 400,
                    errors: [{ path: 'attachments.0', message: 'bad' }],
                })
            ),
            true
        );
        assert.equal(
            isUploadError(withFields('x', { statusCode: 503 })),
            false
        );
        assert.equal(
            isUploadError(
                withFields('x', {
                    statusCode: 400,
                    errors: [{ path: 'content', message: 'too long' }],
                })
            ),
            false
        );
    });
});

describe('target errors', () => {
    it('blames the target for a gone webhook, channel or guild, lost access and a refused login', () => {
        for (const error of [
            withFields('Unknown Webhook', {
                statusCode: 404,
                code: 'UNKNOWN_WEBHOOK',
            }),
            withFields('Unknown Channel', {
                statusCode: 404,
                code: 'UNKNOWN_CHANNEL',
            }),
            withFields('Missing Permissions', {
                statusCode: 403,
                code: 'MISSING_PERMISSIONS',
            }),
            withFields('Thread locked', {
                statusCode: 400,
                code: 'THREAD_LOCKED',
            }),
            withFields('Missing Access', { status: 403, code: 50001 }),
            withFields('Unauthorized', { statusCode: 401, code: 'OTHER' }),
            withFields('HTTP 404: No body', { statusCode: 404 }),
            new MessageError(
                '1',
                withFields('x', { statusCode: 404, code: 'UNKNOWN_WEBHOOK' })
            ),
        ]) {
            assert.equal(isTargetError(error), true, String(error));
        }
    });

    it('leaves errors about one message to that message', () => {
        for (const error of [
            withFields('Invalid Form Body', { statusCode: 400 }),
            withFields('Unknown Sticker', {
                statusCode: 404,
                code: 'UNKNOWN_STICKER',
            }),
            withFields('big', { statusCode: 413, code: 'FILE_SIZE_TOO_LARGE' }),
            withFields('down', { statusCode: 503 }),
            new Error('no status'),
        ]) {
            assert.equal(isTargetError(error), false, String(error));
        }
    });

    it('recognises an unknown webhook and a closed thread', () => {
        assert.equal(
            isUnknownWebhook(withFields('x', { code: 'UNKNOWN_WEBHOOK' })),
            true
        );
        assert.equal(isUnknownWebhook(withFields('x', { code: 10015 })), true);
        assert.equal(
            isUnknownWebhook(withFields('x', { code: 'UNKNOWN_CHANNEL' })),
            false
        );
        assert.equal(
            closedThreadCode(withFields('x', { code: 'THREAD_ARCHIVED' })),
            'THREAD_ARCHIVED'
        );
        assert.equal(closedThreadCode(withFields('x', { code: 'X' })), null);
    });
});

describe('history loop', () => {
    it('polls a waiting job every WAIT_POLL_MS instead of every second', () => {
        let now = 0;
        const throttle = new WaitThrottle(() => now);
        assert.equal(throttle.after({ more: false, waiting: false }), false);
        assert.equal(throttle.after({ more: false, waiting: true }), true);
        now += WAIT_POLL_MS - 1;
        assert.equal(throttle.resting(), true);
        now += 1;
        assert.equal(throttle.resting(), false);
    });

    it('logs a failed link pass and carries on with the others', async () => {
        const logger = createRecordingLogger();
        const ran: string[] = [];
        const importer = {
            run: async (link: { id: string }) => {
                if (link.id === 'a') throw new Error('db down');
                ran.push(link.id);
                return false;
            },
            waiting: async () => false,
        } as unknown as HistoryImporter;
        const result = await importLinks(
            {
                listGuildLinks: async () => [
                    { id: 'a', discordGuildId: '1', fluxerGuildId: '2' },
                    { id: 'b', discordGuildId: '3', fluxerGuildId: '4' },
                ],
            },
            importer,
            logger
        );
        assert.deepEqual(ran, ['b']);
        assert.deepEqual(result, { more: false, waiting: true });
        assert.equal(logger.entries.length, 1);
    });

    it('starts no link once the leader lock is lost, and hands the check to the importer', async () => {
        const passed: unknown[] = [];
        const importer = {
            run: async (_link: unknown, _deadline: number, held: unknown) => {
                passed.push(held);
                return false;
            },
            waiting: async () => false,
        } as unknown as HistoryImporter;
        const links = {
            listGuildLinks: async () => [
                { id: 'a', discordGuildId: '1', fluxerGuildId: '2' },
                { id: 'b', discordGuildId: '3', fluxerGuildId: '4' },
            ],
        };
        let held = true;
        const check = async () => held;
        const logger = createRecordingLogger();
        await importLinks(links, importer, logger, check);
        assert.deepEqual(passed, [check, check]);
        held = false;
        const result = await importLinks(links, importer, logger, check);
        assert.equal(passed.length, 2);
        assert.deepEqual(result, { more: false, waiting: false });
    });
});

it('retains only a known CDN host and HTTP status from a skip', () => {
    const error = new Error(
        'private text https://cdn.discordapp.com/stickers/12.png?token=secret HTTP 404'
    );
    assert.equal(skipReason(error), 'cdn.discordapp.com HTTP 404');
    assert.equal(
        skipReason(new Error('private text token=secret')),
        'message copy failed'
    );
});

it('ignores query values when reading status and supports structured file errors', () => {
    const url = 'https://cdn.discordapp.com/stickers/123.png?token=500';
    assert.equal(
        skipReason(new Error(url + ' HTTP 404')),
        'cdn.discordapp.com HTTP 404'
    );
    assert.equal(
        skipReason(Object.assign(new Error('gone'), { url, status: 410 })),
        'cdn.discordapp.com HTTP 410'
    );
});

it('keeps Discord diagnostics without signed queries, webhook credentials or long tokens', () => {
    const token = 'a'.repeat(40);
    const error = Object.assign(
        new Error(
            `invalid https://cdn.discordapp.com/file.png?sig=secret https://discord.com/api/webhooks/123/hookToken/messages/42 ${token}`
        ),
        { status: 400, code: 50035 }
    );
    const detail = errorDetail(new MessageError('123', error));
    assert.match(detail, /Discord.*400.*50035.*invalid/);
    assert.match(detail, /https:\/\/cdn.discordapp.com\/file.png/);
    assert.match(detail, /webhooks\/123\/\[redacted\]\/messages\/42/);
    assert.doesNotMatch(detail, /secret|hookToken|a{40}/);
});

it('identifies platform errors with a code but no HTTP status', () => {
    const error = Object.assign(new Error('invalid form'), {
        name: 'FluxerAPIError',
        code: 'INVALID_FORM_BODY',
    });
    assert.match(errorDetail(error), /Fluxer.*INVALID_FORM_BODY.*invalid form/);
});

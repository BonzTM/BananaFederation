import type { Webhook as FluxerWebhook } from '@fluxerjs/core';
import { LINK, loadWebhookService } from './fidelity-fakes';
import WebhookEmbed from '../../../src/modules/relay/WebhookEmbed';
import type {
    WebhookMessageData,
    WebhookService,
} from '../../../src/modules/relay/WebhookService';
import { buildDiscordStickerUrl } from '../../../src/modules/relay/buildStickerUrl';
export const STICKER_URL = buildDiscordStickerUrl('141', 160);
const QUOTE = new WebhookEmbed({ description: 'original', color: 0x0b0d0e });

/** A copy that replies natively and sends a native sticker. */
export function nativeCopy(): WebhookMessageData {
    return {
        content: 'hi',
        username: 'alice',
        avatarURL: '',
        embeds: [],
        attachments: [{ url: 'https://cdn/file.png', name: 'file.png' }],
        fidelity: {
            pings: {
                everyone: false,
                users: ['201'],
                roles: [],
                repliedUser: true,
            },
            replyTo: { channelId: '221', messageId: '401' },
            replyQuote: QUOTE.toPlainObject(),
            stickerIds: ['241'],
            stickerImages: [{ url: STICKER_URL, name: 'cat.png' }],
        },
    };
}

/** Shaped like `@fluxerjs/rest` FluxerAPIError (request-manager.js). */
export function apiError(statusCode: number, code: string, errors?: unknown[]) {
    return Object.assign(new Error(code), {
        name: 'FluxerAPIError',
        statusCode,
        code,
        errors,
    });
}

export const GONE = () => apiError(404, 'UNKNOWN_MESSAGE');
export const NO_STICKER = () =>
    apiError(400, 'INVALID_FORM_BODY', [
        {
            path: 'sticker',
            code: 'CUSTOM_STICKER_NOT_FOUND',
            message: 'x',
        },
    ]);
export const THROTTLED = () => apiError(429, 'RATE_LIMITED');
export const DOWN = () => apiError(503, 'SERVICE_UNAVAILABLE');

export type Options = Record<string, unknown>;

/** A Fluxer webhook whose sends throw the scripted errors in turn. */
export function scripted(results: (Error | null)[]) {
    const sent: Options[] = [];
    const webhook = {
        send: async (options: Options) => {
            sent.push(options);
            const result = results[sent.length - 1];
            if (result) throw result;
            return { id: String(sent.length) };
        },
    } as unknown as FluxerWebhook;
    return { webhook, sent };
}

export const CHANNEL_LINK = {
    id: '00000000-0000-4000-8000-000000000001',
    linkId: 'l',
    guildLinkId: LINK.id,
    discordChannelId: '121',
    fluxerChannelId: '221',
    fluxerWebhookId: 'fw',
    fluxerWebhookToken: 'ft',
};

export async function serviceWith(
    webhook: FluxerWebhook
): Promise<WebhookService> {
    const WebhookService = await loadWebhookService();
    const service = new WebhookService();
    service.getFluxerWebhook = async () => webhook;
    return service;
}

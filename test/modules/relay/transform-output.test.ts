import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageAttachmentFlags } from '@fluxerjs/core';
import { FidelityService } from '../../../src/modules/relay/fidelity/service';
import DiscordMessageTransformer from '../../../src/modules/relay/messageTransformer/DiscordMessageTransformer';
import FluxerMessageTransformer from '../../../src/modules/relay/messageTransformer/FluxerMessageTransformer';
import WebhookEmbed from '../../../src/modules/relay/WebhookEmbed';
import type { WebhookMessageData } from '../../../src/modules/relay/WebhookService';
import { discordMessage, FakePorts, fluxerMessage } from './fidelity-fakes';

const avatarURL = 'https://cdn/global.png';
function expected(parts: Partial<WebhookMessageData>) {
    return {
        username: 'alice',
        avatarURL,
        content: '',
        attachments: [],
        embeds: [],
        fidelity: {
            pings: {
                everyone: false,
                users: [],
                roles: [],
                repliedUser: false,
            },
        },
        ...parts,
    };
}

const file = { url: 'https://cdn/a', name: 'a.txt', size: 42, spoiler: false };
const rich = (title: string) => ({ data: { type: 'rich' }, title });
const card = (title: string) => new WebhookEmbed({ title });
const quote = (color: number) =>
    new WebhookEmbed({
        description: 'original',
        color,
        author: { name: 'alice ↩️', iconURL: avatarURL },
    });
const forwardLabel = new WebhookEmbed({
    description: 'Forwarded message ⏩',
    color: 0x0b0d0e,
    footer: { text: 'From another server' },
});

interface Example {
    name: string;
    input: Record<string, unknown>;
    output: Partial<WebhookMessageData>;
}

const discordFiles: Example[] = [
    {
        name: 'spoiler and long filename',
        input: {
            attachments: [
                file,
                { ...file, name: 'x'.repeat(300) + '.png', spoiler: true },
            ],
        },
        output: {
            attachments: [
                { ...file },
                { ...file, name: 'x'.repeat(251) + '.png', spoiler: true },
            ],
        },
    },
    {
        name: 'only rich embeds',
        input: {
            embeds: [rich('one'), { data: { type: 'link' } }, rich('two')],
        },
        output: { embeds: [card('one'), card('two')] },
    },
    {
        name: 'sticker',
        input: { stickers: [{ id: '919', name: 'wave', format: 1 }] },
        output: {
            attachments: [
                {
                    url: 'https://media.discordapp.net/stickers/919.webp?size=160&quality=lossless',
                    name: 'wave.png',
                    spoiler: false,
                },
            ],
        },
    },
    {
        name: 'file without text',
        input: { attachments: [file] },
        output: { attachments: [{ ...file }] },
    },
];

const discordReferences: Example[] = [
    {
        name: 'reply',
        input: {
            content: 'answer',
            reference: { messageId: 'old', channelId: '121' },
            flags: { has: () => false },
            fetchReference: async () => discordMessage({ content: 'original' }),
            embeds: [rich('own')],
        },
        output: { content: 'answer', embeds: [quote(0x0b0d0e), card('own')] },
    },
    {
        name: 'empty forward with files and embeds',
        input: {
            reference: { channelId: 'other' },
            flags: { has: () => true },
            messageSnapshots: {
                first: () =>
                    discordMessage({
                        attachments: [file],
                        embeds: [rich('first'), rich('second')],
                    }),
            },
        },
        output: {
            attachments: [{ ...file }],
            embeds: [forwardLabel, card('first'), card('second')],
        },
    },
    {
        name: 'forward after the outer embeds',
        input: {
            embeds: [rich('outer')],
            reference: { channelId: 'other' },
            flags: { has: () => true },
            messageSnapshots: {
                first: () => discordMessage({ embeds: [rich('inner')] }),
            },
        },
        output: { embeds: [forwardLabel, card('outer'), card('inner')] },
    },
];

const poll: Example = {
    name: 'poll replaces text',
    input: {
        content: 'ignored',
        poll: {
            question: { text: 'When?' },
            answers: [{ text: 'Now' }, { text: null }, { text: 'Later' }],
            expiresTimestamp: 1700000000999,
        },
    },
    output: {
        content: [
            '`[DISCORD POLL]`',
            '**When?**',
            '1. Now',
            '2. Later',
            '-# Poll ends at: <t:1700000000:R>',
            '-# This poll was created on Discord and can only be voted on there.',
        ].join('\n'),
    },
};

const fluxerCases: Example[] = [
    {
        name: 'plain text',
        input: { content: 'hello' },
        output: { content: 'hello' },
    },
    {
        name: 'quote before both embeds',
        input: {
            content: 'answer',
            referencedMessage: fluxerMessage({ content: 'original' }),
            embeds: [{ title: 'one' }, { title: 'two' }],
        },
        output: {
            content: 'answer',
            embeds: [quote(0x252529), card('one'), card('two')],
        },
    },
    {
        name: 'spoiler',
        input: {
            attachments: [
                {
                    url: file.url,
                    filename: file.name,
                    flags: MessageAttachmentFlags.IS_SPOILER,
                },
            ],
        },
        output: {
            attachments: [{ url: file.url, name: file.name, spoiler: true }],
        },
    },
    {
        name: 'sticker after file',
        input: {
            attachments: [{ url: file.url, filename: file.name }],
            stickers: [{ id: '919', name: 'wave', animated: true }],
        },
        output: {
            attachments: [
                { url: file.url, name: file.name, spoiler: false },
                {
                    url: 'https://fluxerusercontent.com/stickers/919.webp?size=160&animated=true',
                    name: 'wave.webp',
                    spoiler: false,
                },
            ],
        },
    },
    {
        name: 'embeds only',
        input: { embeds: [{ title: 'one' }, { title: 'two' }] },
        output: { embeds: [card('one'), card('two')] },
    },
];

for (const enabled of [false, true]) {
    describe(enabled ? 'with fidelity' : 'plain formatting', () => {
        const ref = () => ({
            current: enabled ? new FidelityService(new FakePorts()) : null,
        });
        const mention = {
            name: 'mention',
            input: { content: 'hey <@101>' },
            output: { content: enabled ? 'hey <@201>' : 'hey @alice' },
        };
        for (const example of [
            mention,
            ...discordFiles,
            ...discordReferences,
            poll,
        ]) {
            it('Discord ' + example.name, async () => {
                const transformer = new DiscordMessageTransformer(ref());
                const result = await transformer.transformMessage(
                    discordMessage(example.input)
                );
                assert.deepEqual(result, expected(example.output));
            });
        }
        for (const example of fluxerCases) {
            it('Fluxer ' + example.name, async () => {
                const transformer = new FluxerMessageTransformer(ref());
                const result = await transformer.transformMessage(
                    fluxerMessage(example.input)
                );
                assert.deepEqual(result, expected(example.output));
            });
        }
    });
}

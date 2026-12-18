import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type { EmbedBuilder } from 'discord.js';

async function listHandler(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'list-'));
    const previous = process.env;
    process.env = {
        ...previous,
        BF_CONFIG_PATH: dir,
        BF_DISCORD_TOKEN: 'test',
        BF_FLUXER_TOKEN: 'test',
        BF_FLUXER_BASE_URL: 'https://chat.example.org/',
    };
    t.after(() => {
        process.env = previous;
        rmSync(dir, { recursive: true, force: true });
    });
    const { default: List } =
        await import('../../../src/modules/links/commands/discord/ListDiscordCommandHandler');
    const links = {
        getGuildLinkForDiscordGuild: async () => ({ fluxerGuildId: '123' }),
        getChannelLinksForDiscordGuild: async () => [
            { discordChannelId: '456', fluxerChannelId: '789' },
        ],
    };
    return new List(
        {} as ConstructorParameters<typeof List>[0],
        links as unknown as ConstructorParameters<typeof List>[1],
        { fetchChannel: async () => null } as unknown as ConstructorParameters<
            typeof List
        >[2]
    );
}

it('links listed channels to the configured Fluxer web origin', async (t) => {
    const handler = await listHandler(t);
    let description;
    const message = {
        inGuild: () => true,
        author: { id: '1' },
        guildId: '2',
        guild: {
            members: {
                fetch: async () => ({ permissions: { has: () => true } }),
            },
        },
        reply: async ({ embeds }: { embeds: EmbedBuilder[] }) => {
            description = embeds[0].data.description;
        },
    };
    await handler.handleCommand(
        message as unknown as Parameters<typeof handler.handleCommand>[0],
        'list'
    );
    assert.match(
        description ?? '',
        /\(https:\/\/chat\.example\.org\/channels\/123\/789\)/
    );
});

import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { Client } from 'discord.js';
import type { Sequelize } from 'sequelize';
import type { ModulesConfig } from '../../src/core/config/modules';

// The relay's command base class loads src/core/config/env.ts, which exits the
// process without tokens. Dummy values let the module load in a test.
process.env.BF_FLUXER_TOKEN ||= 'test-token';
process.env.BF_DISCORD_TOKEN ||= 'test-token';

type CommandsModule = typeof import('../../src/wiring/commands');
let commands: CommandsModule;

const CONFIG: ModulesConfig = {
    enabled: true,
    guildSync: true,
    history: false,
    identity: false,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
    warnings: [],
};

const DEPS = {
    sequelize: { getDialect: () => 'postgres' } as Sequelize,
    findGuildLink: async () => null,
    discordOwnerId: null,
    isChannelLinked: async () => false,
};

describe('addonDiscordCommands', () => {
    before(async () => {
        commands = await import('../../src/wiring/commands');
    });

    it('answers sync with "add-ons are off" after failed migrations', async () => {
        const list = commands.moduleDiscordCommands(CONFIG, DEPS, 'failed');
        const handler = list.sync?.({} as Client);
        assert.ok(handler instanceof commands.ModulesOffCommandHandler);
        const replies: unknown[] = [];
        const message = {
            reply: async (options: unknown) => replies.push(options),
            author: { username: 'owner', displayAvatarURL: () => '' },
            content: '!b sync',
        };
        await handler.handleCommand(message as never);
        const embed = (replies[0] as { embeds: { data: object }[] }).embeds[0];
        assert.match(
            (embed.data as { description: string }).description,
            /migrations failed/
        );
    });

    it('registers the real sync command when the tables are ready', () => {
        const list = commands.moduleDiscordCommands(CONFIG, DEPS, 'ready');
        const handler = list.sync?.({} as Client);
        assert.ok(handler);
        assert.ok(!(handler instanceof commands.ModulesOffCommandHandler));
    });

    it('adds nothing without guild-sync', () => {
        const off = { ...CONFIG, guildSync: false };
        assert.deepEqual(
            commands.moduleDiscordCommands(off, DEPS, 'ready'),
            {}
        );
    });
});

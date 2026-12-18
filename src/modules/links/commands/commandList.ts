import {
    EmbedBuilder as DiscordEmbedBuilder,
    MessageReplyOptions,
} from 'discord.js';
import { COMMAND_PREFIX } from '../../../core/config/env';
import {
    MessageSendOptions,
    EmbedBuilder as FluxerEmbedBuilder,
} from '@fluxerjs/core';
import { EmbedColors } from '../../../core/commands/embeds';

export interface CommandInfo {
    description: string;
    usageArgs: string[];
}

export interface Command {
    name: string;
    discord: CommandInfo;
    fluxer: CommandInfo;
}

export type CommandPlatform = 'discord' | 'fluxer';

const commandList: Command[] = [
    {
        name: 'help',
        discord: {
            description:
                'Displays a list of available commands and their descriptions.',
            usageArgs: [],
        },
        fluxer: {
            description:
                'Displays a list of available commands and their descriptions.',
            usageArgs: [],
        },
    },
    {
        name: 'autolink',
        discord: {
            description:
                'Compares unlinked channels across both guilds and proposes links based on name similarity. Run with `confirm` to execute all proposals.',
            usageArgs: ['[confirm]'],
        },
        fluxer: {
            description:
                'Compares unlinked channels across both guilds and proposes links based on name similarity. Run with `confirm` to execute all proposals.',
            usageArgs: ['[confirm]'],
        },
    },
    {
        name: 'link',
        discord: {
            description:
                'Request a server link by ID. Someone with Manage Guild in the target server must run `link accept <code>` there within 10 minutes. Both servers require Manage Guild. For channels, use `link confirm` with Manage Webhooks.',
            usageArgs: [
                '<fluxerGuildId | fluxerChannelId | accept <code> | confirm>',
            ],
        },
        fluxer: {
            description:
                'Request a server link by ID. Someone with Manage Guild in the target server must run `link accept <code>` there within 10 minutes. Both servers require Manage Guild. For channels, use `link confirm` with Manage Webhooks.',
            usageArgs: [
                '<discordGuildId | discordChannelId | accept <code> | confirm>',
            ],
        },
    },
    {
        name: 'unlink',
        discord: {
            description:
                'Unlinks this Discord guild from its linked Fluxer guild, or removes a specific channel link by Fluxer channel ID.',
            usageArgs: ['<fluxerGuildId | fluxerChannelId>'],
        },
        fluxer: {
            description:
                'Unlinks this Fluxer guild from its linked Discord guild, or removes a specific channel link by Discord channel ID.',
            usageArgs: ['<discordGuildId | discordChannelId>'],
        },
    },
    {
        name: 'list',
        discord: {
            description:
                'Lists channel links in up to 10 messages. Owner reports go by DM.',
            usageArgs: [],
        },
        fluxer: {
            description:
                'Lists channel links in up to 10 messages. Owner reports go by DM.',
            usageArgs: [],
        },
    },
    {
        name: 'stats',
        discord: {
            description:
                'Shows statistics about the bot, such as number of linked guilds and channels.',
            usageArgs: [],
        },
        fluxer: {
            description:
                'Shows statistics about the bot, such as number of linked guilds and channels.',
            usageArgs: [],
        },
    },
];

function getStringCommandUsage(
    commandName: string,
    platform: CommandPlatform
): string {
    const command = commandList.find((cmd) => cmd.name === commandName);
    if (!command) return `Command \`${commandName}\` not found.`;
    const commandInfo =
        platform === 'discord' ? command.discord : command.fluxer;
    const baseMessage = `Usage: \`${COMMAND_PREFIX}${commandName} ${commandInfo.usageArgs.join(' ')}\``;
    return `${baseMessage}\n> ${commandInfo.description}`;
}

export function getDiscordCommandUsage(
    commandName: string
): MessageReplyOptions {
    const usageMessage = getStringCommandUsage(commandName, 'discord');
    return {
        embeds: [
            new DiscordEmbedBuilder()
                .setTitle('Command Usage')
                .setDescription(usageMessage)
                .setColor(EmbedColors.Info),
        ],
    };
}
export function getFluxerCommandUsage(commandName: string): MessageSendOptions {
    const usageMessage = getStringCommandUsage(commandName, 'fluxer');
    return {
        embeds: [
            new FluxerEmbedBuilder()
                .setTitle('Command Usage')
                .setDescription(usageMessage)
                .setColor(EmbedColors.Info),
        ],
    };
}

export const getHelpMessage = (platform: CommandPlatform): string => {
    function getHelpLine(command: Command): string {
        const commandInfo =
            platform === 'discord' ? command.discord : command.fluxer;

        const usage =
            commandInfo.usageArgs && commandInfo.usageArgs.length > 0
                ? `${COMMAND_PREFIX}${command.name} ${commandInfo.usageArgs.join(' ')}`
                : `${COMMAND_PREFIX}${command.name}`;

        return `- \`${usage}\`: ${commandInfo.description}`;
    }

    const helpMessage = `
**Available Commands:**
${commandList.map((cmd) => getHelpLine(cmd)).join('\n')}

Use \`${COMMAND_PREFIX}<command>\` in a server channel. The bridge ignores commands from bots and in DMs.

-# BananaFederation · Contact this server’s operator for support, data access or deletion requests.
    `;

    return helpMessage;
};

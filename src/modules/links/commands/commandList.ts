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
            description: 'Shows commands. Requires Manage Webhooks.',
            usageArgs: [],
        },
        fluxer: {
            description: 'Shows commands. Requires Manage Webhooks.',
            usageArgs: [],
        },
    },
    {
        name: 'autolink',
        discord: {
            description:
                'Requires Manage Webhooks. Matches channels by name. Check audiences first. `autolink confirm` links every proposed pair immediately.',
            usageArgs: ['[confirm]'],
        },
        fluxer: {
            description:
                'Requires Manage Webhooks. Matches channels by name. Check audiences first. `autolink confirm` links every proposed pair immediately.',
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
                'Previews removing the whole bridge (Manage Guild) or one channel pair (Manage Webhooks). Run `unlink confirm` within five minutes to remove it.',
            usageArgs: ['<fluxerGuildId | fluxerChannelId | confirm>'],
        },
        fluxer: {
            description:
                'Previews removing the whole bridge (Manage Guild) or one channel pair (Manage Webhooks). Run `unlink confirm` within five minutes to remove it.',
            usageArgs: ['<discordGuildId | discordChannelId | confirm>'],
        },
    },
    {
        name: 'list',
        discord: {
            description:
                'Lists channel links with Manage Webhooks. Owners get `list all` and `list <server-id>` reports by DM.',
            usageArgs: [],
        },
        fluxer: {
            description:
                'Lists channel links with Manage Webhooks. Owners get `list all` and `list <server-id>` reports by DM.',
            usageArgs: [],
        },
    },
    {
        name: 'stats',
        discord: {
            description:
                'Shows bridge statistics and invites. Requires Manage Webhooks.',
            usageArgs: [],
        },
        fluxer: {
            description:
                'Shows bridge statistics and invites. Requires Manage Webhooks.',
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

Use \`${COMMAND_PREFIX}<command>\` in a server channel. The bridge ignores bot messages and prefixed DMs.

Server owners: use \`${COMMAND_PREFIX}sync status\` on Discord when server sync is enabled. Members: DM the bot \`link\` without a prefix when identity is enabled.

-# BananaFederation · Contact this server’s operator for support, data access or deletion requests.
    `;

    return helpMessage;
};

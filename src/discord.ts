import { applyEdit } from './modules/relay';
import {
    Client,
    EmbedBuilder,
    Events,
    GatewayIntentBits,
    Partials,
} from 'discord.js';
import {
    COMMAND_PREFIX,
    DELETE_INVOCATION,
    DISCORD_TOKEN,
} from './core/config/env';
import { EmbedColors } from './core/commands/embeds';
import logger from './core/logger/logger';
import { isFluxerApiBlocked } from './core/platforms/fluxerApiGuard';
import CommandRegistry from './core/commands/CommandRegistry';
import DiscordCommandHandler from './core/commands/DiscordCommandHandler';
import {
    isCommandString,
    parseCommandString,
} from './core/commands/parseCommandString';
import { LinkService } from './modules/links';
import LinkDiscordCommandHandler from './modules/links/commands/discord/LinkDiscordCommandHandler';
import UnlinkDiscordCommandHandler from './modules/links/commands/discord/UnlinkDiscordCommandHandler';
import ListDiscordCommandHandler from './modules/links/commands/discord/ListDiscordCommandHandler';
import type { WebhookService } from './modules/relay';
import DiscordToFluxerMessageRelay from './modules/relay/messageRelay/DiscordToFluxerMessageRelay';
import HelpDiscordCommandHandler from './modules/links/commands/discord/HelpDiscordCommandHandler';
import AutolinkDiscordCommandHandler from './modules/links/commands/discord/AutolinkDiscordCommandHandler';
import HealthCheckService from './core/health/HealthCheckService';
import FluxerEntityResolver from './core/platforms/entityResolver/FluxerEntityResolver';
import DiscordEntityResolver from './core/platforms/entityResolver/DiscordEntityResolver';
import DiscordMessageTransformer from './modules/relay/messageTransformer/DiscordMessageTransformer';
import MetricsService from './core/health/MetricsService';
import type { MessageQueueService } from './modules/relay';
import { FluxerStatsService } from './modules/links';
import { DiscordStatsService } from './modules/links';
import StatsDiscordCommandHandler from './modules/links/commands/discord/StatsDiscordCommandHandler';
import { DbStatsService } from './modules/links';
// the relay's channel check (src/modules/relay/channels.ts).
import { isRelayedDiscordChannel } from './modules/relay';
// the add-on extension type (src/wiring/bootstrap.ts).
import type { DiscordClientExtension } from './wiring/bootstrap';
// tells real edits from pin and preview updates.
import { isContentEdit } from './modules/relay';
// keeps base commands out of DMs (src/core/modules/intents.ts).
import { relayCommandAllowed } from './core/modules/intents';
// relay catch-up (src/modules/relay/catchUp).
import { orderedChange, type CatchUpHooks } from './modules/relay';

const startDiscordClient = async ({
    linkService,
    webhookService,
    healthCheckService,
    discordEntityResolver,
    fluxerEntityResolver,
    metricsService,
    queueService,
    discordStatsService,
    fluxerStatsService,
    dbStatsService,
    // what the enabled add-ons add (src/wiring/bootstrap.ts).
    extend = {},
    // relay catch-up (src/modules/relay/catchUp).
    catchUp,
}: {
    linkService: LinkService;
    webhookService: WebhookService;
    healthCheckService: HealthCheckService;
    discordEntityResolver: DiscordEntityResolver;
    fluxerEntityResolver: FluxerEntityResolver;
    metricsService?: MetricsService;
    queueService?: MessageQueueService;
    discordStatsService: DiscordStatsService;
    fluxerStatsService: FluxerStatsService;
    dbStatsService: DbStatsService;
    // add-on intents, partials and commands.
    extend?: Partial<DiscordClientExtension>;
    catchUp?: CatchUpHooks;
}): Promise<Client> => {
    const client = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
            ...(extend.intents ?? []),
        ],
        partials: [
            Partials.Message,
            Partials.Channel,
            ...(extend.partials ?? []),
        ],
        presence: {
            status: 'online',
            activities: [
                {
                    name: 'Bridging to Fluxer',
                    type: 0,
                },
            ],
        },
    });

    webhookService.setDiscordClient(client);
    healthCheckService.setDiscordClient(client);
    discordEntityResolver.setDiscordClient(client);
    discordStatsService.setClient(client);

    const messageTransformer = new DiscordMessageTransformer();
    const messageRelay = new DiscordToFluxerMessageRelay({
        linkService,
        webhookService,
        messageTransformer,
        metricsService,
        queueService,
        fluxerEntityResolver,
    });
    // catch-up relays through this same relay; live copies wait
    // behind a running catch-up of their channel (src/modules/relay/catchUp).
    const relayLive = catchUp
        ? catchUp.discord.bind(messageRelay)
        : (message: Parameters<typeof messageRelay.relayMessage>[0]) =>
              messageRelay.relayMessage(message);

    const commandRegistry = new CommandRegistry<DiscordCommandHandler>();
    commandRegistry.registerCommand(
        'help',
        new HelpDiscordCommandHandler(client)
    );
    commandRegistry.registerCommand(
        'stats',
        new StatsDiscordCommandHandler(
            client,
            discordStatsService,
            fluxerStatsService,
            dbStatsService
        )
    );
    commandRegistry.registerCommand(
        'link',
        new LinkDiscordCommandHandler(
            client,
            linkService,
            webhookService,
            fluxerEntityResolver
        )
    );
    commandRegistry.registerCommand(
        'unlink',
        new UnlinkDiscordCommandHandler(client, linkService, webhookService)
    );
    commandRegistry.registerCommand(
        'list',
        new ListDiscordCommandHandler(client, linkService, fluxerEntityResolver)
    );
    commandRegistry.registerCommand(
        'autolink',
        new AutolinkDiscordCommandHandler(
            client,
            linkService,
            webhookService,
            fluxerEntityResolver
        )
    );
    for (const [name, create] of Object.entries(extend.commands ?? {})) {
        commandRegistry.registerCommand(name, create(client));
    }

    client.once(Events.ClientReady, () => {
        logger.info(`Discord bot logged in as ${client.user?.tag}`);

        if (queueService) {
            queueService
                .drain(webhookService, linkService)
                .catch(() => logger.error('Startup queue drain failed'));
            queueService.startDrainInterval(webhookService, linkService);
        }

        healthCheckService.pushDiscordHealthStatus();
        setInterval(async () => {
            await healthCheckService.pushDiscordHealthStatus();
        }, 30_000);
    });

    client.on(Events.Error, (error) => {
        logger.error('Discord client error:', error);
    });

    client.on(Events.MessageDelete, async (message) =>
        orderedChange(catchUp?.discord, message.channelId, logger, async () => {
            if (!message.inGuild()) return;

            if (
                await queueService?.beforeChange(
                    'discord_to_fluxer',
                    message.id,
                    linkService
                )
            )
                return;
            const messageLink =
                await linkService.getMessageLinkByDiscordMessageId(message.id);
            if (!messageLink) return;

            const channelLink = await linkService.getChannelLinkById(
                messageLink.channelLinkId
            );
            if (!channelLink) return;

            const guildLink = await linkService.getGuildLinkById(
                channelLink.guildLinkId
            );
            if (!guildLink) return;

            if (isFluxerApiBlocked()) return;

            const msg = await fluxerEntityResolver.fetchMessage(
                guildLink.fluxerGuildId,
                channelLink.fluxerChannelId,
                messageLink.fluxerMessageId
            );
            if (!msg) {
                logger.error(
                    'Could not find linked Fluxer message to delete for Discord message ID:',
                    message.id
                );
                return;
            }

            await msg.delete();
            await linkService.deleteMessageLink(messageLink.id);
        })
    );

    client.on(Events.MessageUpdate, async (_oldMessage, newMessage) =>
        orderedChange(
            catchUp?.discord,
            newMessage.channelId,
            logger,
            async (receivedAt) => {
                if (newMessage.webhookId) return;
                // a pin or link preview is not an edit; relaying it marks the
                // copy "(edited)" (src/modules/relay/edits.ts).
                if (!isContentEdit(_oldMessage, newMessage, receivedAt)) return;

                const render = async (guildId: string) =>
                    messageTransformer.transformMessage(
                        newMessage,
                        await fluxerEntityResolver.fetchEmojis(guildId)
                    );
                await applyEdit({
                    direction: 'discord_to_fluxer',
                    sourceId: newMessage.id,
                    links: linkService,
                    queue: queueService,
                    webhooks: webhookService,
                    render,
                });
            }
        )
    );

    const handleCommand = async (message: Parameters<typeof relayLive>[0]) => {
        const { command, args } = parseCommandString(
            message.content,
            COMMAND_PREFIX
        );
        const handler = commandRegistry.getCommandHandler(command);
        if (!handler) {
            await message.reply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription(
                            `Unknown command: \`${command}\`\nUse \`${COMMAND_PREFIX}help\` to see available commands.`
                        )
                        .setColor(EmbedColors.Error)
                        .setFooter({
                            text: `${message.author.username} used ${message.content}`,
                            iconURL: message.author.displayAvatarURL(),
                        })
                        .setTimestamp(),
                ],
            });
            return;
        }

        try {
            await handler.handleCommand(message, command, ...args);
        } catch {
            logger.error(`Error executing discord command "${command}"`);
        }

        if (DELETE_INVOCATION && message.inGuild()) {
            message
                .delete()
                .catch(() =>
                    logger.error('Failed to delete invocation message')
                );
        }
    };

    client.on(Events.MessageCreate, async (message) => {
        if (message.author.id === client.user?.id) return;

        if (
            message.inGuild() &&
            message.webhookId &&
            isCommandString(message.content, COMMAND_PREFIX)
        ) {
            const webhookLink =
                await linkService.getChannelLinkByDiscordChannelId(
                    message.channelId
                );
            if (
                webhookLink &&
                webhookLink.discordWebhookId === message.webhookId
            )
                return;
        }

        if (
            isCommandString(message.content, COMMAND_PREFIX) &&
            !message.author.bot &&
            // add-on DM intents never open base commands to DMs.
            relayCommandAllowed(message.inGuild(), extend.intents ?? [])
        ) {
            await handleCommand(message);
        }

        if (
            message.inGuild() &&
            // announcement and voice-channel chat relay like text
            // channels; neither is a TextChannel. Threads stay with the
            // guild-sync add-on's thread relay.
            isRelayedDiscordChannel(message.channel) &&
            !isCommandString(message.content, COMMAND_PREFIX)
        ) {
            await relayLive(message).catch(() =>
                logger.error(
                    `Live discord relay failed for source ${message.id}`
                )
            );
        }
    });

    await client.login(DISCORD_TOKEN);

    return client;
};

export default startDiscordClient;

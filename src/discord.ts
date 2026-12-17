import { applyEdit } from './services/messageRelay/applyEdit';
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
import { LinkService } from './services/LinkService';
import LinkDiscordCommandHandler from './commands/discord/handlers/LinkDiscordCommandHandler';
import UnlinkDiscordCommandHandler from './commands/discord/handlers/UnlinkDiscordCommandHandler';
import ListDiscordCommandHandler from './commands/discord/handlers/ListDiscordCommandHandler';
import { WebhookService } from './services/WebhookService';
import DiscordToFluxerMessageRelay from './services/messageRelay/DiscordToFluxerMessageRelay';
import HelpDiscordCommandHandler from './commands/discord/handlers/HelpDiscordCommandHandler';
import AutolinkDiscordCommandHandler from './commands/discord/handlers/AutolinkDiscordCommandHandler';
import HealthCheckService from './core/health/HealthCheckService';
import FluxerEntityResolver from './core/platforms/entityResolver/FluxerEntityResolver';
import DiscordEntityResolver from './core/platforms/entityResolver/DiscordEntityResolver';
import DiscordMessageTransformer from './services/messageTransformer/DiscordMessageTransformer';
import MetricsService from './core/health/MetricsService';
import MessageQueueService from './services/MessageQueueService';
import FluxerStatsService from './services/statsService/FluxerStatsService';
import DiscordStatsService from './services/statsService/DiscordStatsService';
import StatsDiscordCommandHandler from './commands/discord/handlers/StatsDiscordCommandHandler';
import { DbStatsService } from './services/DbStatsService';
// the relay's channel check (src/relay-extras/channels.ts).
import { isRelayedDiscordChannel } from './relay-extras/channels';
// the add-on extension type (src/addons/bootstrap.ts).
import type { DiscordClientExtension } from './addons/bootstrap';
// tells real edits from pin and preview updates.
import { isContentEdit } from './relay-extras/edits';
// keeps base commands out of DMs (src/addons/intents.ts).
import { relayCommandAllowed } from './addons/intents';
// relay catch-up (src/relay-extras/catchUp).
import { orderedChange, type CatchUpHooks } from './relay-extras/catchUp/gate';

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
    // what the enabled add-ons add (src/addons/bootstrap.ts).
    extend = {},
    // relay catch-up (src/relay-extras/catchUp).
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
    // behind a running catch-up of their channel (src/relay-extras/catchUp).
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
                // copy "(edited)" (src/relay-extras/edits.ts).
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

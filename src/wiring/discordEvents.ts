import type { GuildRequests } from '../modules/links/commands/guildRequests';
import { bulkDelete, type DeleteCandidates } from './bulkDelete';
import type { FidelityRef } from '../modules/relay';
import { applyEdit, createTypingRelay } from '../modules/relay';
import {
    Client,
    type ClientOptions,
    EmbedBuilder,
    Events,
    GatewayIntentBits,
    Partials,
} from 'discord.js';
import {
    COMMAND_PREFIX,
    DELETE_INVOCATION,
    RELAY_TYPING,
    DISCORD_TOKEN,
} from '../core/config/env';
import { EmbedColors } from '../core/commands/embeds';
import logger from '../core/logger/logger';
import * as guard from '../core/platforms/fluxerApiGuard';
import CommandRegistry from '../core/commands/CommandRegistry';
import DiscordCommandHandler from '../core/commands/DiscordCommandHandler';
import {
    isCommandString,
    parseCommandString,
} from '../core/commands/parseCommandString';
import { LinkService } from '../modules/links';
import LinkDiscordCommandHandler from '../modules/links/commands/discord/LinkDiscordCommandHandler';
import UnlinkDiscordCommandHandler from '../modules/links/commands/discord/UnlinkDiscordCommandHandler';
import ListDiscordCommandHandler from '../modules/links/commands/discord/ListDiscordCommandHandler';
import type { WebhookService } from '../modules/relay';
import DiscordToFluxerMessageRelay from '../modules/relay/messageRelay/DiscordToFluxerMessageRelay';
import HelpDiscordCommandHandler from '../modules/links/commands/discord/HelpDiscordCommandHandler';
import AutolinkDiscordCommandHandler from '../modules/links/commands/discord/AutolinkDiscordCommandHandler';
import HealthCheckService from '../core/health/HealthCheckService';
import FluxerEntityResolver from '../core/platforms/entityResolver/FluxerEntityResolver';
import DiscordEntityResolver from '../core/platforms/entityResolver/DiscordEntityResolver';
import DiscordMessageTransformer from '../modules/relay/messageTransformer/DiscordMessageTransformer';
import MetricsService from '../core/health/MetricsService';
import type { MessageQueueService } from '../modules/relay';
import { FluxerStatsService } from '../modules/links';
import { DiscordStatsService } from '../modules/links';
import StatsDiscordCommandHandler from '../modules/links/commands/discord/StatsDiscordCommandHandler';
import { DbStatsService } from '../modules/links';
// the relay's channel check (src/modules/relay/channels.ts).
import {
    isRelayedDiscordChannel,
    isRelayedFluxerChannel,
} from '../modules/relay';
// the add-on extension type (src/wiring/bootstrap.ts).
import type { DiscordClientExtension } from './bootstrap';
// tells real edits from pin and preview updates.
import { isContentEdit } from '../modules/relay';
// keeps base commands out of DMs (src/core/modules/intents.ts).
import { relayCommandAllowed } from '../core/modules/intents';
// relay catch-up (src/modules/relay/catchUp).
import { orderedChange, type CatchUpHooks } from '../modules/relay';
import { connectDiscordClient } from '../core/platforms/discordClient';

type Services = {
    deleteCandidates: DeleteCandidates;
    fidelityRef: Readonly<FidelityRef>;
    guildRequests: GuildRequests;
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
};

function clientOptions(extend: Partial<DiscordClientExtension>): ClientOptions {
    return {
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
            ...(RELAY_TYPING ? [GatewayIntentBits.GuildMessageTyping] : []),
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
    };
}

function bindClient(
    client: Client,
    {
        webhookService,
        healthCheckService,
        discordEntityResolver,
        discordStatsService,
    }: Services
) {
    webhookService.setDiscordClient(client);
    healthCheckService.setDiscordClient(client);
    discordEntityResolver.setDiscordClient(client);
    discordStatsService.setClient(client);
}

function createRelay({
    linkService,
    webhookService,
    metricsService,
    queueService,
    fluxerEntityResolver,
    catchUp,
    fidelityRef,
}: Services) {
    const messageTransformer = new DiscordMessageTransformer(fidelityRef);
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
    return { messageTransformer, relayLive };
}

function createCommands(client: Client, services: Services) {
    const {
        discordStatsService,
        fluxerStatsService,
        dbStatsService,
        extend = {},
    } = services;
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
    registerLinkCommands(client, commandRegistry, services);
    for (const [name, create] of Object.entries(extend.commands ?? {})) {
        commandRegistry.registerCommand(name, create(client));
    }
    return commandRegistry;
}

function registerLinkCommands(
    client: Client,
    commandRegistry: CommandRegistry<DiscordCommandHandler>,
    {
        linkService,
        webhookService,
        guildRequests,
        fluxerEntityResolver,
    }: Services
) {
    commandRegistry.registerCommand(
        'link',
        new LinkDiscordCommandHandler(
            client,
            linkService,
            webhookService,
            fluxerEntityResolver,
            guildRequests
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
}

function registerLifecycle(
    client: Client,
    { healthCheckService, queueService, webhookService, linkService }: Services
) {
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
}

function registerDelete(client: Client, services: Services) {
    const remove = (id: string) => deleteCopy(id, services);
    client.on(Events.MessageDelete, (message) =>
        orderedChange(
            services.catchUp?.discord,
            message.channelId,
            { side: 'discord', change: 'delete' },
            logger,
            async () => {
                if (message.inGuild()) await remove(message.id);
            }
        )
    );
    client.on(Events.MessageBulkDelete, (messages, channel) =>
        bulkDelete('discord', channel.id, messages, services, remove)
    );
}

async function deleteCopy(
    id: string,
    { queueService, linkService, fluxerEntityResolver }: Services
) {
    if (await queueService?.beforeChange('discord_to_fluxer', id, linkService))
        return;
    const messageLink = await linkService.getMessageLinkByDiscordMessageId(id);
    if (!messageLink) return;

    const channelLink = await linkService.getChannelLinkById(
        messageLink.channelLinkId
    );
    if (!channelLink) return;

    const guildLink = await linkService.getGuildLinkById(
        channelLink.guildLinkId
    );
    if (!guildLink) return;

    if (guard.isFluxerApiBlocked()) return;

    const msg = await fluxerEntityResolver.fetchMessage(
        guildLink.fluxerGuildId,
        channelLink.fluxerChannelId,
        messageLink.fluxerMessageId
    );
    if (!msg) {
        logger.error(
            'Could not find linked Fluxer message to delete for Discord message ID:',
            id
        );
        return;
    }

    await msg.delete();
    await linkService.deleteMessageLink(messageLink.id);
}

function registerUpdate(
    client: Client,
    messageTransformer: DiscordMessageTransformer,
    {
        catchUp,
        queueService,
        linkService,
        webhookService,
        fluxerEntityResolver,
    }: Services
) {
    client.on(Events.MessageUpdate, async (_oldMessage, newMessage) =>
        orderedChange(
            catchUp?.discord,
            newMessage.channelId,
            { side: 'discord', change: 'edit' },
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
}

type RelayLive = ReturnType<typeof createRelay>['relayLive'];

function createCommandHandler(
    commandRegistry: CommandRegistry<DiscordCommandHandler>
) {
    const handleCommand = async (message: Parameters<RelayLive>[0]) => {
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
    return handleCommand;
}

function registerCreate(
    client: Client,
    relayLive: RelayLive,
    handleCommand: ReturnType<typeof createCommandHandler>,
    { linkService, extend = {} }: Services
) {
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
}

function typingRelay({
    linkService,
    fluxerEntityResolver,
    metricsService,
}: Services) {
    return createTypingRelay({
        destination: 'fluxer',
        guard,
        now: Date.now,
        lookup: async (id) => {
            const link = await linkService.getChannelLinkByDiscordChannelId(id);
            return link?.fluxerChannelId ?? null;
        },
        resolve: async (id) => {
            const channel = await fluxerEntityResolver.resolveChannel(id);
            return isRelayedFluxerChannel(channel) ? channel : null;
        },
        debug: (message) => logger.debug(message),
        count: (outcome) =>
            metricsService?.countTyping('discord_to_fluxer', outcome),
    });
}

function registerTyping(client: Client, services: Services) {
    const relay = typingRelay(services);
    client.on(Events.TypingStart, (event) => {
        void relay({
            selfId: client.user?.id,
            channelId: event.channel.id,
            guildId: event.guild?.id,
            userId: event.user.id,
            source: async () => ({
                bot: event.user.bot,
                relayed: isRelayedDiscordChannel(event.channel),
            }),
        });
    });
}

function registerEvents(client: Client, services: Services) {
    bindClient(client, services);
    const { messageTransformer, relayLive } = createRelay(services);
    const commandRegistry = createCommands(client, services);
    registerLifecycle(client, services);
    registerDelete(client, services);
    registerUpdate(client, messageTransformer, services);
    const handleCommand = createCommandHandler(commandRegistry);
    registerCreate(client, relayLive, handleCommand, services);
    if (RELAY_TYPING) registerTyping(client, services);
}

const startDiscordClient = (services: Services): Promise<Client> =>
    connectDiscordClient(
        clientOptions(services.extend ?? {}),
        DISCORD_TOKEN,
        (client) => registerEvents(client, services)
    );
export default startDiscordClient;

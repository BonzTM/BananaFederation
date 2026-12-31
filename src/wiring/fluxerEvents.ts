import type { GuildRequests } from '../modules/links/commands/guildRequests';
import { bulkDelete, type DeleteCandidates } from './bulkDelete';
import * as guard from '../core/platforms/fluxerApiGuard';
import type { FidelityRef } from '../modules/relay';
import { applyEdit, createTypingRelay } from '../modules/relay';
import {
    Client,
    ClientOptions,
    EmbedBuilder,
    Events,
    Message,
    PartialMessage,
} from '@fluxerjs/core';
import CommandRegistry from '../core/commands/CommandRegistry';
import {
    isCommandString,
    parseCommandString,
} from '../core/commands/parseCommandString';
import { EmbedColors } from '../core/commands/embeds';
import logger from '../core/logger/logger';
import FluxerCommandHandler from '../core/commands/FluxerCommandHandler';
import {
    COMMAND_PREFIX,
    DELETE_INVOCATION,
    RELAY_TYPING,
    AUTODISCOVERY_FLUXER_DOMAIN,
    FLUXER_TOKEN,
    FLUXER_API_URL,
    FLUXER_CHANNEL_CACHE_LIMIT,
    FLUXER_GUILD_CACHE_LIMIT,
    FLUXER_MEDIA_URL,
    FLUXER_STATIC_CDN_URL,
    FLUXER_INVITE_URL,
} from '../core/config/env';
import { LinkService } from '../modules/links';
import LinkFluxerCommandHandler from '../modules/links/commands/fluxer/LinkFluxerCommandHandler';
import UnlinkFluxerCommandHandler from '../modules/links/commands/fluxer/UnlinkFluxerCommandHandler';
import ListFluxerCommandHandler from '../modules/links/commands/fluxer/ListFluxerCommandHandler';
import type { WebhookService } from '../modules/relay';
import FluxerToDiscordMessageRelay from '../modules/relay/messageRelay/FluxerToDiscordMessageRelay';
import HelpFluxerCommandHandler from '../modules/links/commands/fluxer/HelpFluxerCommandHandler';
import AutolinkFluxerCommandHandler from '../modules/links/commands/fluxer/AutolinkFluxerCommandHandler';
import HealthCheckService from '../core/health/HealthCheckService';
import FluxerEntityResolver from '../core/platforms/entityResolver/FluxerEntityResolver';
import DiscordEntityResolver from '../core/platforms/entityResolver/DiscordEntityResolver';
import FluxerMessageTransformer from '../modules/relay/messageTransformer/FluxerMessageTransformer';
import MetricsService from '../core/health/MetricsService';
import type { MessageQueueService } from '../modules/relay';
import StatsFluxerCommandHandler from '../modules/links/commands/fluxer/StatsFluxerCommandHandler';
import { DiscordStatsService } from '../modules/links';
import { FluxerStatsService } from '../modules/links';
import { DbStatsService } from '../modules/links';
// the relay's channel check (src/modules/relay/channels.ts).
import {
    isRelayedDiscordChannel,
    isRelayedFluxerChannel,
} from '../modules/relay';
// tells real edits from pin and preview updates.
import { isContentEdit } from '../modules/relay';
// relay catch-up (src/modules/relay/catchUp).
import { orderedChange, type CatchUpHooks } from '../modules/relay';
import {
    connectFluxerClient,
    FLUXER_REST_TIMEOUT_MS,
} from '../core/platforms/fluxerClient';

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
    catchUp?: CatchUpHooks;
    followVoice?: (client: Client) => void;
};

function clientOptions() {
    const clientOptions: ClientOptions = {
        intents: 0,
        // the library's 15 s request limit aborts uploads of large
        // attachments, which Fluxer accepts up to 50 MiB (fluxerFiles.ts).
        rest: { timeout: FLUXER_REST_TIMEOUT_MS },
        waitForGuilds: true,
        cache: {
            guilds: FLUXER_GUILD_CACHE_LIMIT,
            channels: FLUXER_CHANNEL_CACHE_LIMIT,
        },
        presence: {
            status: 'online',
            customStatus: {
                text: 'Bridging to Discord',
            },
        },
        instance: {
            api: FLUXER_API_URL || undefined,
            media: FLUXER_MEDIA_URL || undefined,
            static_cdn: FLUXER_STATIC_CDN_URL || undefined,
            invite: FLUXER_INVITE_URL || undefined,
        },
    };
    return clientOptions;
}

function bindClient(
    client: Client,
    {
        webhookService,
        healthCheckService,
        fluxerEntityResolver,
        fluxerStatsService,
    }: Services
) {
    webhookService.setFluxerClient(client);
    healthCheckService.setFluxerClient(client);
    fluxerEntityResolver.setFluxerClient(client);
    fluxerStatsService.setClient(client);
}

function createRelay({
    linkService,
    webhookService,
    metricsService,
    queueService,
    discordEntityResolver,
    catchUp,
    fidelityRef,
}: Services) {
    const messageTransformer = new FluxerMessageTransformer(fidelityRef);
    const messageRelay = new FluxerToDiscordMessageRelay({
        linkService,
        webhookService,
        messageTransformer,
        metricsService,
        queueService,
        discordEntityResolver,
    });
    // catch-up relays through this same relay; live copies wait
    // behind a running catch-up of their channel (src/modules/relay/catchUp).
    // A restarted client binds its new relay in place of the old one.
    const relayLive = catchUp
        ? catchUp.fluxer.bind(messageRelay)
        : (message: Message) => messageRelay.relayMessage(message);
    return { messageTransformer, relayLive };
}

function createCommands(client: Client, services: Services) {
    const { discordStatsService, fluxerStatsService, dbStatsService } =
        services;
    const commandRegistry = new CommandRegistry<FluxerCommandHandler>();
    commandRegistry.registerCommand(
        'help',
        new HelpFluxerCommandHandler(client)
    );
    commandRegistry.registerCommand(
        'stats',
        new StatsFluxerCommandHandler(
            client,
            discordStatsService,
            fluxerStatsService,
            dbStatsService
        )
    );
    registerLinkCommands(client, commandRegistry, services);
    return commandRegistry;
}

function registerLinkCommands(
    client: Client,
    commandRegistry: CommandRegistry<FluxerCommandHandler>,
    {
        linkService,
        webhookService,
        guildRequests,
        discordEntityResolver,
    }: Services
) {
    commandRegistry.registerCommand(
        'link',
        new LinkFluxerCommandHandler(
            client,
            linkService,
            webhookService,
            discordEntityResolver,
            guildRequests
        )
    );
    commandRegistry.registerCommand(
        'unlink',
        new UnlinkFluxerCommandHandler(client, linkService, webhookService)
    );
    commandRegistry.registerCommand(
        'list',
        new ListFluxerCommandHandler(client, linkService, discordEntityResolver)
    );
    commandRegistry.registerCommand(
        'autolink',
        new AutolinkFluxerCommandHandler(
            client,
            linkService,
            webhookService,
            discordEntityResolver
        )
    );
}

function registerLifecycle(client: Client, { healthCheckService }: Services) {
    client.once(Events.Ready, () => {
        logger.info('Fluxer bot is ready!');
        healthCheckService.pushFluxerHealthStatus();
    });

    client.on(Events.Error, (error) => {
        logger.error('Fluxer client error:', error);
    });
}

function registerDelete(client: Client, services: Services) {
    const remove = (id: string) => deleteCopy(id, services);
    client.on(Events.MessageDelete, (message: PartialMessage) =>
        orderedChange(
            services.catchUp?.fluxer,
            message.channelId,
            { side: 'fluxer', change: 'delete' },
            logger,
            () => remove(message.id)
        )
    );
    client.on(Events.MessageDeleteBulk, ({ channelId, ids }) =>
        bulkDelete('fluxer', channelId, ids, services, remove)
    );
}

async function deleteCopy(
    id: string,
    { queueService, linkService, discordEntityResolver }: Services
) {
    if (await queueService?.beforeChange('fluxer_to_discord', id, linkService))
        return;
    const messageLink = await linkService.getMessageLinkByFluxerMessageId(id);
    if (!messageLink) return;

    const channelLink = await linkService.getChannelLinkById(
        messageLink.channelLinkId
    );
    if (!channelLink) return;

    const guildLink = await linkService.getGuildLinkById(
        channelLink.guildLinkId
    );
    if (!guildLink) return;

    const msg = await discordEntityResolver.fetchMessage(
        guildLink.discordGuildId,
        channelLink.discordChannelId,
        messageLink.discordMessageId
    );
    if (!msg) {
        logger.error(
            'Could not find linked Discord message to delete for Fluxer message ID:',
            id
        );
        return;
    }

    await msg.delete();
    await linkService.deleteMessageLink(messageLink.id);
}

function registerUpdate(
    client: Client,
    messageTransformer: FluxerMessageTransformer,
    {
        catchUp,
        queueService,
        linkService,
        webhookService,
        discordEntityResolver,
    }: Services
) {
    client.on(Events.MessageUpdate, async (_oldMessage, updatedMessage) =>
        orderedChange(
            catchUp?.fluxer,
            updatedMessage.channelId,
            { side: 'fluxer', change: 'edit' },
            logger,
            async (receivedAt) => {
                if (!updatedMessage.partial && updatedMessage.webhookId) return;

                if (
                    updatedMessage.partial &&
                    !(await linkService.getChannelLinkByFluxerChannelId(
                        updatedMessage.channelId
                    ))
                )
                    return;
                const newMessage = updatedMessage.partial
                    ? await updatedMessage.fetch()
                    : updatedMessage;
                if (newMessage.webhookId) return;
                // a pin or link preview is not an edit; relaying it marks the
                // copy "(edited)" (src/modules/relay/edits.ts).
                if (!isContentEdit(_oldMessage, newMessage, receivedAt)) return;

                const render = async (guildId: string) =>
                    messageTransformer.transformMessage(
                        newMessage,
                        await discordEntityResolver.fetchEmojis(guildId)
                    );
                await applyEdit({
                    direction: 'fluxer_to_discord',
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
    commandRegistry: CommandRegistry<FluxerCommandHandler>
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
                            text: `${message.author.username} used ${message.content} • ${new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`,
                            iconURL:
                                (
                                    message.author as {
                                        avatarURL?: () => string | undefined;
                                    }
                                ).avatarURL?.() ?? undefined,
                        })
                        .setTimestamp(),
                ],
            });
            return;
        }

        try {
            await handler.handleCommand(message, command, ...args);
        } catch {
            logger.error(`Error executing fluxer command "${command}"`);
        }

        if (DELETE_INVOCATION && message.guildId) {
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
    { linkService }: Services
) {
    client.on(Events.MessageCreate, async (message) => {
        if (message.author.id === client.user?.id) return;

        if (
            message.guildId &&
            message.webhookId &&
            isCommandString(message.content, COMMAND_PREFIX)
        ) {
            const webhookLink =
                await linkService.getChannelLinkByFluxerChannelId(
                    message.channelId
                );
            if (
                webhookLink &&
                webhookLink.fluxerWebhookId === message.webhookId
            )
                return;
        }

        if (
            message.guildId &&
            !message.author.bot &&
            isCommandString(message.content, COMMAND_PREFIX)
        ) {
            await handleCommand(message);
        }

        if (
            message.guildId &&
            // voice-channel chat relays too. VoiceChannel is not a
            // TextChannel (AnnouncementChannel is); threads are neither.
            isRelayedFluxerChannel(message.channel) &&
            !isCommandString(message.content, COMMAND_PREFIX)
        ) {
            await relayLive(message).catch(() =>
                logger.error(
                    `Live fluxer relay failed for source ${message.id}`
                )
            );
        }
    });
}

function typingRelay({
    linkService,
    discordEntityResolver,
    metricsService,
}: Services) {
    return createTypingRelay({
        destination: 'discord',
        guard,
        now: Date.now,
        lookup: async (id) => {
            const link = await linkService.getChannelLinkByFluxerChannelId(id);
            return link?.discordChannelId ?? null;
        },
        resolve: async (id) => {
            const channel = await discordEntityResolver.resolveChannel(id);
            return channel &&
                isRelayedDiscordChannel(channel) &&
                'sendTyping' in channel
                ? channel
                : null;
        },
        debug: (message) => logger.debug(message),
        count: (outcome) =>
            metricsService?.countTyping('fluxer_to_discord', outcome),
    });
}

function registerTyping(client: Client, services: Services) {
    const relay = typingRelay(services);
    client.on(Events.TypingStart, (event) => {
        void relay({
            selfId: client.user?.id,
            ...event,
            source: async () => {
                const user = await client.users.resolve(event.userId);
                return {
                    bot: user.bot,
                    relayed:
                        !user.bot &&
                        !guard.isFluxerApiBlocked() &&
                        isRelayedFluxerChannel(
                            await client.channels.resolve(event.channelId)
                        ),
                };
            },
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
    services.followVoice?.(client);
}

const startFluxerClient = (services: Services): Promise<Client> =>
    connectFluxerClient(
        clientOptions(),
        AUTODISCOVERY_FLUXER_DOMAIN,
        FLUXER_TOKEN,
        (client) => registerEvents(client, services)
    );
export default startFluxerClient;

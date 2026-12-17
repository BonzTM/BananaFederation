import type { Client as FluxerClient } from '@fluxerjs/core';
import type { Client as DiscordClient } from 'discord.js';
import type { Sequelize } from 'sequelize';
import type { FeatureModule, ModuleContext } from '../../core/modules/host';
import { PostgresThreadMessages } from '../../core/mapping/threadMessages';
import { PostgresObjectMap } from '../../core/mapping/objectMap';
import { followFluxerClient } from '../../core/platforms/followFluxerClient';
import { EmojiTranslator } from './emojiMap';
import { listenToDiscord, listenToFluxer, type Wrap } from './events';
import { installFidelity } from './fidelity/install';
import { FidelityService } from './fidelity/service';
import type { FidelityPorts } from './fidelity/types';
import { PostgresHistoryPairs } from './historyPairs';
import { excludingChannels, pairFinder } from './pairs';
import { PinRelay } from './pinRelay';
import { ClientPlatform } from './platform';
import { ReactionRelay } from './reactionRelay';
import type { RelayLookupPorts, Side } from './types';
import type { FindPair } from './pairs';

/**
 * Live reactions and pins, started with the guild-sync add-on. They are
 * mirrored on every message pair the bridge knows: channel relay copies,
 * thread relay copies and imported history copies (src/modules/relay/pairs.ts).
 *
 * Message fidelity (src/modules/relay/fidelity/) starts and stops with them: the relay's
 * transformers map mentions, emojis, pings, names, replies and stickers
 * while it is installed.
 *
 * Mode: like guild-sync's thread relay, this runs in dry-run and apply and
 * stops in read-only. Dry-run governs structure plans, not live relaying;
 * read-only (set by an admin, or tripped by a failed structure write)
 * stops every add-on write. Mode is read per event, so a trip takes
 * effect at once.
 *
 * Errors: listeners run through the boundary's live failure policy
 * (src/core/modules/isolation.ts). Repeated errors pause one feature, such as
 * pins, for a few minutes; they never switch the add-ons to read-only.
 */

export const RELAY_EXTRAS_NAME = 'relay-extras';

export interface RelayExtrasDeps {
    readonly discordClient: DiscordClient;
    readonly fluxerClientRef: { readonly current: FluxerClient | null };
    readonly sequelize: Sequelize;
    /** Relay lookups (ReactionPorts section of src/guild-sync/relayBridge.ts). */
    readonly lookups: RelayLookupPorts;
    /** BF_ADDONS_EXCLUDE_CHANNELS: Discord channels and categories left out. */
    readonly excludedChannels?: ReadonlySet<string>;
}

// The store, unfiltered pair lookup and logger are shared at start.
export type FidelityFactory = (
    store: PostgresObjectMap,
    findPair: FindPair,
    logger: ModuleContext['logger']
) => FidelityPorts;

export interface RelayExtras {
    start(context: ModuleContext): Promise<void>;
    stop(): Promise<void>;
}

function buildRelays(
    deps: RelayExtrasDeps,
    context: ModuleContext,
    ports: FidelityFactory
) {
    const messages = new PostgresThreadMessages(deps.sequelize);
    const store = new PostgresObjectMap(deps.sequelize);
    const { lookups, discordClient, fluxerClientRef } = deps;
    const platform = new ClientPlatform(discordClient, fluxerClientRef);
    const history = new PostgresHistoryPairs(deps.sequelize);
    const anyPair = pairFinder({
        bridgedMessage: (side, id) => lookups.bridgedMessage(side, id),
        threadMessage: (side, id) => messages.findThreadMessage(side, id),
        historyMessage: (side, id) => history.historyMessage(side, id),
    });
    const findPair = excludingChannels(
        anyPair,
        deps.excludedChannels ?? new Set(),
        (id) => platform.discordLineage(id)
    );
    const active = () => context.mode.mode !== 'read-only';
    const botId = (side: Side) =>
        (side === 'discord'
            ? discordClient.user?.id
            : fluxerClientRef.current?.user?.id) ?? null;
    const emojis = new EmojiTranslator({
        loadObjectMap: (id) => store.loadObjectMap(id),
        guildEmoji: (side, link, id) => lookups.guildEmoji(side, link, id),
        now: Date.now,
    });
    const { logger } = context;
    const fidelity = new FidelityService(ports(store, anyPair, logger));
    return {
        fidelity,
        reactions: new ReactionRelay({
            findPair,
            emojis,
            platform,
            botId,
            active,
            logger,
        }),
        pins: new PinRelay({
            findPair,
            platform,
            active,
            now: Date.now,
            logger,
        }),
    };
}

export function createRelayExtras(
    deps: RelayExtrasDeps,
    ports: FidelityFactory
): RelayExtras {
    let stopListening: (() => void) | null = null;
    return {
        async start(context) {
            const relays = buildRelays(deps, context, ports);
            const wrap: Wrap = (task, fn) =>
                context.boundary.handler(RELAY_EXTRAS_NAME, task, fn);
            const stopDiscord = listenToDiscord(
                deps.discordClient,
                relays,
                wrap
            );
            const stopFluxer = followFluxerClient(
                deps.fluxerClientRef,
                (client) => listenToFluxer(client, relays, wrap)
            );
            installFidelity(relays.fidelity);
            stopListening = () => {
                installFidelity(null);
                stopDiscord();
                stopFluxer();
            };
        },
        async stop() {
            stopListening?.();
            stopListening = null;
        },
    };
}

/**
 * Runs the relay extras inside another add-on's lifecycle, so they start
 * and stop with guild-sync without a new add-on key.
 */
export function withRelayExtras(
    inner: FeatureModule,
    extras: RelayExtras
): FeatureModule {
    return {
        name: inner.name,
        async start(context) {
            await inner.start(context);
            try {
                await extras.start(context);
            } catch (error) {
                // The host stops only add-ons that started; leave none half up.
                await inner.stop();
                throw error;
            }
        },
        async stop() {
            try {
                await extras.stop();
            } finally {
                await inner.stop();
            }
        },
    };
}

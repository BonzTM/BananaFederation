import { RepeatingTask } from '../../../core/modules/loop';
import type MetricsService from '../../../core/health/MetricsService';
import { moduleDatabaseState } from '../../../core/modules/state';
import sequelize from '../../../core/db/sequelize';
import type { LinkService } from '../../links';
import { COMMAND_PREFIX } from '../../../core/config/env';
import logger from '../../../core/logger/logger';
import type { Side } from '../types';
import { requireCatchUpConfig } from '../../../core/config/catchUp';
import { createRelayCatchUp, type RelayCatchUp } from './relayCatchUp';
import type { CatchUpLink } from './runner';
import { SqlCatchUpStore } from './store';

/**
 * The catch-up entry point for the relay's src/main.ts. It loads
 * the relay's env, database and logger, so it stays apart from src/modules/relay/catchUp/relayCatchUp.ts,
 * which tests load without BananaFederation's environment.
 */

/** Relay lookups catch-up reads. */
type CatchUpLinkService = Pick<
    LinkService,
    | 'getAllGuildLinks'
    | 'getChannelLinksForDiscordGuild'
    | 'getMessageLinkByDiscordMessageId'
    | 'getMessageLinkByFluxerMessageId'
>;

/** Bound on the guild links one run reads. */
const MAX_GUILD_LINKS = 1_000;

/** Every channel link, guild by guild. */
export async function allChannelLinks(
    linkService: CatchUpLinkService
): Promise<CatchUpLink[]> {
    const guilds = await linkService.getAllGuildLinks();
    if (guilds.length > MAX_GUILD_LINKS)
        throw new Error('Recovery guild limit exceeded');
    const links: CatchUpLink[] = [];
    for (const guild of guilds) {
        const channels = await linkService.getChannelLinksForDiscordGuild(
            guild.discordGuildId
        );
        links.push(...channels);
    }
    return links;
}

/** True when the relay recorded a message link for the message. */
export function bridgedCheck(linkService: CatchUpLinkService) {
    return async (side: Side, messageId: string): Promise<boolean> => {
        const link =
            side === 'discord'
                ? await linkService.getMessageLinkByDiscordMessageId(messageId)
                : await linkService.getMessageLinkByFluxerMessageId(messageId);
        return link !== null && link !== undefined;
    };
}

/**
 * Validate before starting clients. Serialize live and scheduled work
 * for each source channel throughout the process lifetime.
 */
export function configureCatchUp(
    linkService: CatchUpLinkService,
    metrics: MetricsService
): RelayCatchUp {
    const config = requireCatchUpConfig(process.env);
    metrics.recoveryEnabled.set(Number(config.enabled));
    if (!config.enabled) logger.info('[catch-up] Relay catch-up is off');
    let more = false;
    let offset = 0;
    const runner = createRelayCatchUp({
        observe: (summary) => {
            more =
                !summary ||
                !!summary.failed ||
                !!summary.incompleteSides ||
                !!summary.unfinished;
            offset += Math.max(1, summary?.links ?? 0);
            metrics.recoveryAt.setToCurrentTime();
            metrics.recoveryFailures.set(summary?.failed ?? 1);
            metrics.recoveryPending.set(
                summary ? summary.incompleteSides + summary.unfinished * 2 : -1
            );
            if (summary && !more && !summary.failed)
                metrics.recoverySuccess.setToCurrentTime();
        },
        config,
        store: new SqlCatchUpStore(
            sequelize,
            () => moduleDatabaseState() === 'ready'
        ),
        bridged: bridgedCheck(linkService),
        listLinks: async () => {
            const links = await allChannelLinks(linkService);
            const start = offset % Math.max(1, links.length);
            return [...links.slice(start), ...links.slice(0, start)];
        },
        commandPrefix: COMMAND_PREFIX,
        startedAt: new Date(),
        logger,
    });
    let loop: RepeatingTask | undefined;
    return {
        ...runner,
        async start(clients) {
            if (!config.enabled || loop) return;
            loop = new RepeatingTask(
                async () => {
                    await runner.start(clients);
                    return more;
                },
                60_000,
                10 * 60_000
            );
            loop.start();
        },
    };
}

import { Router } from 'express';
import type { Client as DiscordClient } from 'discord.js';
import { LinkService } from '../../services/LinkService';
import { WebhookService } from '../../services/WebhookService';
import logger from '../../utils/logging/logger';
import type { FluxerClientRef } from '../clientRefs';
import {
    DiscordManageGuild,
    FluxerManageGuild,
    hasDiscordGuildPermission,
    hasFluxerGuildPermission,
    requireBoth,
} from '../middleware/auth';
import type { CreateGuildLinkBody } from '../types';
import { guildList, managedGuilds } from '../guildList';
import { guildPermissions as discordPermissions } from '../oauth/discordOAuth';
import { guildPermissions as fluxerPermissions } from '../oauth/fluxerOAuth';

export function createGuildsRouter({
    linkService,
    webhookService,
    discordClient,
    fluxerClientRef,
}: {
    linkService: LinkService;
    webhookService: WebhookService;
    discordClient: DiscordClient;
    fluxerClientRef: FluxerClientRef;
}): Router {
    const router = Router();

    router.get('/guilds', async (req, res) => {
        const discord = managedGuilds(req.session.discord?.guilds ?? [], (g) =>
            discordPermissions(g).has(DiscordManageGuild)
        );
        const fluxer = managedGuilds(req.session.fluxer?.guilds ?? [], (g) =>
            fluxerPermissions(g).has(FluxerManageGuild)
        );
        const links =
            discord.size || fluxer.size
                ? await linkService.getAllGuildLinks()
                : [];
        res.json(
            guildList(
                links,
                { managed: discord, live: discordClient.guilds.cache },
                { managed: fluxer, live: fluxerClientRef.current?.guilds }
            )
        );
    });

    router.post('/guild-links', requireBoth, async (req, res) => {
        const { discordGuildId, fluxerGuildId } =
            req.body as Partial<CreateGuildLinkBody>;
        if (!discordGuildId || !fluxerGuildId) {
            res.status(400).json({
                error: 'discordGuildId and fluxerGuildId are required',
            });
            return;
        }
        if (
            !hasDiscordGuildPermission(req, discordGuildId, DiscordManageGuild)
        ) {
            res.status(403).json({
                error: 'You do not manage that Discord guild',
            });
            return;
        }
        if (!hasFluxerGuildPermission(req, fluxerGuildId, FluxerManageGuild)) {
            res.status(403).json({
                error: 'You do not manage that Fluxer guild',
            });
            return;
        }

        try {
            const link = await linkService.createGuildLink(
                discordGuildId,
                fluxerGuildId
            );
            res.status(201).json({ guildLinkId: link.id });
        } catch (err) {
            res.status(409).json({ error: (err as Error).message });
        }
    });

    router.delete('/guild-links/:id', async (req, res) => {
        const link = await linkService.getGuildLinkById(req.params.id);
        if (!link) {
            res.status(404).json({ error: 'Guild link not found' });
            return;
        }

        const canManage =
            hasDiscordGuildPermission(
                req,
                link.discordGuildId,
                DiscordManageGuild
            ) ||
            hasFluxerGuildPermission(
                req,
                link.fluxerGuildId,
                FluxerManageGuild
            );
        if (!canManage) {
            res.status(403).json({
                error: 'You do not manage either linked guild',
            });
            return;
        }

        try {
            const channelLinks = await linkService
                .getChannelLinksForDiscordGuild(link.discordGuildId)
                .catch(() => []);
            for (const channelLink of channelLinks) {
                await webhookService
                    .deleteDiscordWebhook(
                        channelLink.discordWebhookId,
                        channelLink.discordWebhookToken
                    )
                    .catch((err) =>
                        logger.error(
                            'Failed to delete Discord webhook during guild unlink:',
                            err
                        )
                    );
                await webhookService
                    .deleteFluxerWebhook(
                        channelLink.fluxerWebhookId,
                        channelLink.fluxerWebhookToken
                    )
                    .catch((err) =>
                        logger.error(
                            'Failed to delete Fluxer webhook during guild unlink:',
                            err
                        )
                    );
            }
            await linkService.removeGuildLinkFromDiscord(link.discordGuildId);
            res.status(204).end();
        } catch (err) {
            res.status(500).json({ error: (err as Error).message });
        }
    });

    return router;
}

import { Router, type Request, type Response } from 'express';
import { unlinkGuild } from '../../links';
import {
    authorizedGuild,
    fields,
    route,
    type Dependencies,
} from './linkRoutes';
import logger from '../../../core/logger/logger';

import {
    DiscordManageGuild,
    FluxerManageGuild,
    hasDiscordGuildPermission,
    hasFluxerGuildPermission,
    requireBoth,
} from '../middleware/auth';

import { guildList, managedGuilds } from '../guildList';
import { guildPermissions as discordPermissions } from '../oauth/discordOAuth';
import { guildPermissions as fluxerPermissions } from '../oauth/fluxerOAuth';

async function listGuilds(
    { linkService, discordClient, fluxerClientRef }: Dependencies,
    req: Request,
    res: Response
) {
    const discord = managedGuilds(req.session.discord?.guilds ?? [], (g) =>
        discordPermissions(g).has(DiscordManageGuild)
    );
    const fluxer = managedGuilds(req.session.fluxer?.guilds ?? [], (g) =>
        fluxerPermissions(g).has(FluxerManageGuild)
    );
    const links =
        discord.size || fluxer.size ? await linkService.getAllGuildLinks() : [];
    res.json(
        guildList(
            links,
            { managed: discord, live: discordClient.guilds.cache },
            { managed: fluxer, live: fluxerClientRef.current?.guilds }
        )
    );
}

async function createGuild(
    { linkService }: Dependencies,
    req: Request,
    res: Response
) {
    const pair = managedPair(req, res);
    if (!pair) return;
    const { discordGuildId, fluxerGuildId } = pair;
    const link = await linkService.createGuildLink(
        discordGuildId,
        fluxerGuildId
    );
    res.status(201).json({ guildLinkId: link.id });
}

function managedPair(req: Request, res: Response) {
    const { discordGuildId, fluxerGuildId } = fields(req.body);
    if (!discordGuildId || !fluxerGuildId) {
        res.status(400).json({
            error: 'discordGuildId and fluxerGuildId are required',
        });
        return;
    }
    if (
        typeof discordGuildId !== 'string' ||
        !hasDiscordGuildPermission(req, discordGuildId, DiscordManageGuild)
    ) {
        res.status(403).json({
            error: 'You do not manage that Discord guild',
        });
        return;
    }
    if (
        typeof fluxerGuildId !== 'string' ||
        !hasFluxerGuildPermission(req, fluxerGuildId, FluxerManageGuild)
    ) {
        res.status(403).json({
            error: 'You do not manage that Fluxer guild',
        });
        return;
    }

    return { discordGuildId, fluxerGuildId };
}

async function removeGuild(
    { linkService, webhookService }: Dependencies,
    req: Request,
    res: Response
) {
    const link = await authorizedGuild(
        linkService,
        req,
        res,
        String(req.params.id),
        'guild'
    );
    if (!link) return;
    await unlinkGuild(
        linkService,
        webhookService,
        logger,
        'Discord',
        link.discordGuildId,
        link.id
    );
    res.status(204).end();
}

export function createGuildsRouter(deps: Dependencies): Router {
    const router = Router();
    router.get('/guilds', route(deps, 'Failed to list guilds', listGuilds));
    router.post(
        '/guild-links',
        requireBoth,
        route(deps, 'Failed to create guild link', createGuild)
    );
    router.delete(
        '/guild-links/:id',
        route(deps, 'Failed to remove guild link', removeGuild)
    );
    return router;
}

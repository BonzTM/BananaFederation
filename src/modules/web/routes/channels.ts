import { Router, type Request, type Response } from 'express';
import logger from '../../../core/logger/logger';
import {
    matchChannels,
    linkChannel,
    unlinkChannel,
    executeProposals,
    type GuildLink,
} from '../../links';
import {
    authorizedGuild,
    fields,
    route,
    failure,
    type Dependencies,
} from './linkRoutes';
import { channelState } from './channelState';
import type {
    ChannelLinkSummary,
    GuildChannelsResponse,
    AutolinkPreviewResponse,
    AutolinkResponse,
} from '../types';

function channelGuild(deps: Dependencies, req: Request, res: Response) {
    return authorizedGuild(
        deps.linkService,
        req,
        res,
        String(req.params.id),
        'channel'
    );
}

async function listChannels(deps: Dependencies, req: Request, res: Response) {
    const link = await channelGuild(deps, req, res);
    if (!link) return;
    res.json(channelListing(await channelState(deps, link)));
}

type State = Awaited<ReturnType<typeof channelState>>;
function channelListing(state: State): GuildChannelsResponse {
    const {
        channelLinks,
        discordChannels,
        fluxerChannels,
        unlinkedDiscordChannels,
        unlinkedFluxerChannels,
    } = state;

    const linked: ChannelLinkSummary[] = channelLinks.map((l) => ({
        id: l.id,
        discordChannel: {
            id: l.discordChannelId,
            name:
                discordChannels.find((c) => c.id === l.discordChannelId)
                    ?.name ?? l.discordChannelId,
        },
        fluxerChannel: {
            id: l.fluxerChannelId,
            name:
                fluxerChannels.find((c) => c.id === l.fluxerChannelId)?.name ??
                l.fluxerChannelId,
        },
    }));

    return {
        linked,
        unlinkedDiscordChannels,
        unlinkedFluxerChannels,
    };
}

async function proposals(deps: Dependencies, link: GuildLink) {
    const { unlinkedDiscordChannels, unlinkedFluxerChannels } =
        await channelState(deps, link);
    const matches = matchChannels(
        unlinkedDiscordChannels,
        unlinkedFluxerChannels
    );

    return { matches, unlinkedDiscordChannels, unlinkedFluxerChannels };
}

async function preview(deps: Dependencies, req: Request, res: Response) {
    const link = await channelGuild(deps, req, res);
    if (!link) return;
    const { matches, unlinkedDiscordChannels, unlinkedFluxerChannels } =
        await proposals(deps, link);
    const response: AutolinkPreviewResponse = {
        proposals: matches.map((m) => ({
            discordChannel: m.discord,
            fluxerChannel: m.fluxer,
            score: m.score,
        })),
        unmatchedDiscordCount: unlinkedDiscordChannels.length - matches.length,
        unmatchedFluxerCount: unlinkedFluxerChannels.length - matches.length,
    };
    res.json(response);
}

async function autolink(deps: Dependencies, req: Request, res: Response) {
    const link = await channelGuild(deps, req, res);
    if (!link) return;
    const { matches } = await proposals(deps, link);
    const attempts = await executeProposals(
        deps.webhookService,
        deps.linkService,
        link,
        matches,
        logger,
        (_proposal, error) =>
            failure(error, 'Failed to create channel link', link.id).error
    );
    const results = attempts.map((attempt) => {
        const { discord, fluxer } = attempt.proposal;
        const pair = { discordChannel: discord, fluxerChannel: fluxer };
        return attempt.error ? { ...pair, error: attempt.error } : pair;
    });
    const response: AutolinkResponse = {
        linkedCount: results.filter((r) => !('error' in r)).length,
        results,
    };
    res.json(response);
}

async function createChannel(deps: Dependencies, req: Request, res: Response) {
    const body = channelFields(req, res);
    if (!body) return;
    const { guildLinkId, discordChannelId, fluxerChannelId } = body;
    const link = await authorizedGuild(
        deps.linkService,
        req,
        res,
        guildLinkId,
        'channel'
    );
    if (!link) return;
    const pair = selectedChannels(
        await channelState(deps, link),
        discordChannelId,
        fluxerChannelId,
        res
    );
    if (!pair) return;
    const channel = await linkChannel(
        deps.webhookService,
        deps.linkService,
        { guildLinkId: link.id, ...pair },
        logger
    );
    res.status(201).json({ id: channel.id });
}

function channelFields(req: Request, res: Response) {
    const { guildLinkId, discordChannelId, fluxerChannelId } = fields(req.body);
    if (
        typeof guildLinkId !== 'string' ||
        !guildLinkId ||
        !discordChannelId ||
        !fluxerChannelId
    ) {
        res.status(400).json({
            error: 'guildLinkId, discordChannelId and fluxerChannelId are required',
        });
        return;
    }

    return { guildLinkId, discordChannelId, fluxerChannelId };
}

function selectedChannels(
    state: State,
    discordChannelId: unknown,
    fluxerChannelId: unknown,
    res: Response
) {
    const { unlinkedDiscordChannels, unlinkedFluxerChannels } = state;
    if (
        typeof discordChannelId !== 'string' ||
        !unlinkedDiscordChannels.some((c) => c.id === discordChannelId)
    ) {
        res.status(400).json({
            error: 'discordChannelId does not belong to this guild link',
        });
        return undefined;
    }
    if (
        typeof fluxerChannelId !== 'string' ||
        !unlinkedFluxerChannels.some((c) => c.id === fluxerChannelId)
    ) {
        res.status(400).json({
            error: 'fluxerChannelId does not belong to this guild link',
        });
        return undefined;
    }

    return { discordChannelId, fluxerChannelId };
}

async function removeChannel(
    { linkService, webhookService }: Dependencies,
    req: Request,
    res: Response
) {
    const channel = await linkService.getChannelLinkById(String(req.params.id));
    const link = await authorizedGuild(
        linkService,
        req,
        res,
        channel?.guildLinkId,
        'channel'
    );
    if (!link || !channel) return;
    await unlinkChannel(
        linkService,
        webhookService,
        logger,
        'Discord',
        link.discordGuildId,
        channel.linkId,
        channel.id
    );
    res.status(204).end();
}

export function createChannelsRouter(deps: Dependencies): Router {
    const router = Router();
    router.get(
        '/guild-links/:id/channels',
        route(deps, 'Failed to list channels', listChannels)
    );
    router.get(
        '/guild-links/:id/autolink',
        route(deps, 'Failed to preview automatic links', preview)
    );
    router.post(
        '/guild-links/:id/autolink',
        route(deps, 'Failed to link channels', autolink)
    );
    router.post(
        '/channel-links',
        route(deps, 'Failed to create channel link', createChannel)
    );
    router.delete(
        '/channel-links/:id',
        route(deps, 'Failed to remove channel link', removeChannel)
    );
    return router;
}

import type { Request, Response, RequestHandler } from 'express';
import type { Client } from 'discord.js';
import {
    conflictMessage,
    type LinkService,
    type LinkWebhooks,
} from '../../links';
import logger from '../../../core/logger/logger';
import type { FluxerClientRef } from '../clientRefs';
import {
    DiscordManageGuild,
    DiscordManageWebhooks,
    FluxerManageGuild,
    FluxerManageWebhooks,
    hasDiscordGuildPermission,
    hasFluxerGuildPermission,
} from '../middleware/auth';

export interface Dependencies {
    linkService: LinkService;
    webhookService: LinkWebhooks;
    discordClient: Client;
    fluxerClientRef: FluxerClientRef;
}

export function fields(body: unknown): Record<string, unknown> {
    return body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
}

export async function authorizedGuild(
    service: LinkService,
    req: Request,
    res: Response,
    id: string | undefined,
    scope: 'channel' | 'guild'
) {
    // A missing channel still gets a guild lookup. Never authorize the fallback row.
    const link = await service.getGuildLinkById(
        id ?? '00000000-0000-0000-0000-000000000000'
    );
    const channel = scope === 'channel';
    if (
        id &&
        link &&
        (hasDiscordGuildPermission(
            req,
            link.discordGuildId,
            channel ? DiscordManageWebhooks : DiscordManageGuild
        ) ||
            hasFluxerGuildPermission(
                req,
                link.fluxerGuildId,
                channel ? FluxerManageWebhooks : FluxerManageGuild
            ))
    )
        return link;
    res.status(403).json({
        error: channel
            ? 'You do not have Manage Webhooks on either linked guild'
            : 'You do not manage either linked guild',
    });
    return undefined;
}

// SDK messages, stacks and request objects can contain authenticated URLs.
function errorKind(error: unknown) {
    if (!(error instanceof Error)) return typeof error;
    if (
        'code' in error &&
        typeof error.code === 'string' &&
        [
            'ECONNREFUSED',
            'ECONNRESET',
            'ETIMEDOUT',
            'ENOTFOUND',
            'EAI_AGAIN',
        ].includes(error.code)
    )
        return error.code;
    if (error instanceof TypeError) return 'TypeError';
    if (error instanceof RangeError) return 'RangeError';
    return 'Error';
}

export function failure(error: unknown, message: string, id: unknown) {
    const conflict = conflictMessage(error);
    if (conflict) return { status: 409, error: conflict };
    logger.error(message, {
        linkId:
            typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)
                ? id
                : undefined,
        error: errorKind(error),
    });
    return { status: 500, error: message };
}

type Handler = (
    deps: Dependencies,
    req: Request,
    res: Response
) => Promise<void>;
export function route(
    deps: Dependencies,
    message: string,
    handler: Handler
): RequestHandler {
    return async (req, res) => {
        try {
            await handler(deps, req, res);
        } catch (err) {
            const { status, error } = failure(
                err,
                message,
                req.params.id ?? fields(req.body).guildLinkId
            );
            res.status(status).json({ error });
        }
    };
}

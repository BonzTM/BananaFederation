import express from 'express';
import path from 'path';
import type { Client as DiscordClient } from 'discord.js';
import { LinkService } from '../links';
import type { WebhookService } from '../relay';
import { DbStatsService } from '../links';
import type { StatsService } from '../links';
import {
    isProduction,
    WEB_PUBLIC_URL,
    WEB_TRUST_PROXY,
} from '../../core/config/env';
import logger from '../../core/logger/logger';
import type { FluxerClientRef } from './clientRefs';
import { createSessionMiddleware } from './session';
import { rateLimit } from './middleware/rateLimit';
import { requireOrigin } from './middleware/origin';
import { expireIdentities } from './sessionPolicy';
import { createAuthRouter } from './routes/auth';
import invitesRouter from './routes/invites';
import { createGuildsRouter } from './routes/guilds';
import { createChannelsRouter } from './routes/channels';
import { createAdminRouter } from './routes/admin';

const DASHBOARD_DIST = path.join(
    __dirname,
    '..',
    '..',
    '..',
    'dashboard',
    'dist'
);

type Dependencies = {
    now?: () => number;
    linkService: LinkService;
    webhookService: WebhookService;
    discordClient: DiscordClient;
    fluxerClientRef: FluxerClientRef;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    discordStatsService: StatsService<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fluxerStatsService: StatsService<any>;
    dbStatsService: DbStatsService;
};

function requestFailure(err: unknown) {
    const details = err && typeof err === 'object' ? err : {};
    const type =
        'type' in details && typeof details.type === 'string'
            ? details.type
            : 'unknown';
    const status =
        'status' in details &&
        typeof details.status === 'number' &&
        Number.isInteger(details.status)
            ? details.status
            : 500;
    logger.error('Web dashboard request failed', { type, status });
    if (
        !('expose' in details) ||
        details.expose !== true ||
        status < 400 ||
        status > 499
    )
        return { status: 500, error: 'Internal server error' };
    if (status === 413) return { status, error: 'Request body too large' };
    if (status === 400) return { status, error: 'Malformed request body' };
    return { status, error: 'Invalid request' };
}

export async function createWebApp(
    deps: Dependencies
): Promise<express.Express> {
    const app = express();
    app.set('trust proxy', WEB_TRUST_PROXY);
    app.disable('x-powered-by');

    // The create handlers validate JSON primitives like an empty object.
    app.use(express.json({ strict: false }));
    const now = deps.now ?? Date.now;
    const publicUrl = new URL(WEB_PUBLIC_URL);
    app.use('/api', rateLimit(now), requireOrigin(publicUrl));
    app.use(await createSessionMiddleware());
    app.use('/api', expireIdentities(now, publicUrl));

    app.use('/api/auth', createAuthRouter(now));
    app.use('/api', invitesRouter);
    app.use('/api', createGuildsRouter(deps));
    app.use('/api', createChannelsRouter(deps));
    app.use('/api', createAdminRouter(deps));
    app.use((req, res, next) => {
        if (req.path.startsWith('/api')) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        next();
    });

    if (isProduction) {
        app.use(express.static(DASHBOARD_DIST));
        app.get('/*splat', (_req, res) => {
            res.sendFile(path.join(DASHBOARD_DIST, 'index.html'));
        });
    } else {
        app.get('/', (_req, res) => {
            res.send(
                'BananaFederation dashboard API is running. Run the dashboard dev server (pnpm --dir dashboard dev) for the UI.'
            );
        });
    }

    const errorHandler: express.ErrorRequestHandler = (
        err,
        _req,
        res,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        _next
    ) => {
        const { status, error } = requestFailure(err);
        res.status(status).json({ error });
    };
    app.use(errorHandler);

    return app;
}

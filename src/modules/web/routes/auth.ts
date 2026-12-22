import { Router } from 'express';
import { randomBytes } from 'crypto';
import * as discordOAuth from '../oauth/discordOAuth';
import * as fluxerOAuth from '../oauth/fluxerOAuth';
import logger from '../../../core/logger/logger';
import { isOwner } from '../middleware/auth';
import type { MeResponse } from '../types';

export function createAuthRouter(now: () => number): Router {
    const router = Router();
    registerDiscord(router, now);
    registerFluxer(router, now);
    registerSessionRoutes(router);
    return router;
}

function registerDiscord(router: Router, now: () => number) {
    router.get('/discord/login', (req, res) => {
        const state = randomBytes(16).toString('hex');
        req.session.oauthState = { ...req.session.oauthState, discord: state };
        res.redirect(discordOAuth.buildAuthorizeUrl(state));
    });

    router.get('/discord/callback', async (req, res) => {
        const { code, state } = req.query;
        if (
            typeof code !== 'string' ||
            typeof state !== 'string' ||
            state !== req.session.oauthState?.discord
        ) {
            res.status(400).send('Invalid OAuth state or missing code.');
            return;
        }
        if (req.session.oauthState) delete req.session.oauthState.discord;

        try {
            const identity = await discordOAuth.completeLogin(code);
            req.session.discord = { ...identity, loggedInAt: now() };
            res.redirect('/');
        } catch (err) {
            logger.error('Discord OAuth callback failed:', err);
            res.status(500).send('Discord login failed.');
        }
    });
}

function registerFluxer(router: Router, now: () => number) {
    router.get('/fluxer/login', (req, res) => {
        const state = randomBytes(16).toString('hex');
        req.session.oauthState = { ...req.session.oauthState, fluxer: state };
        res.redirect(fluxerOAuth.buildAuthorizeUrl(state));
    });

    router.get('/fluxer/callback', async (req, res) => {
        const { code, state } = req.query;
        if (
            typeof code !== 'string' ||
            typeof state !== 'string' ||
            state !== req.session.oauthState?.fluxer
        ) {
            res.status(400).send('Invalid OAuth state or missing code.');
            return;
        }
        if (req.session.oauthState) delete req.session.oauthState.fluxer;

        try {
            const identity = await fluxerOAuth.completeLogin(code);
            req.session.fluxer = { ...identity, loggedInAt: now() };
            res.redirect('/');
        } catch (err) {
            logger.error('Fluxer OAuth callback failed:', err);
            res.status(500).send('Fluxer login failed.');
        }
    });
}

function registerSessionRoutes(router: Router) {
    router.get('/me', (req, res) => {
        const response: MeResponse = {
            discord: req.session.discord
                ? {
                      id: req.session.discord.id,
                      username: req.session.discord.username,
                      avatarUrl: req.session.discord.avatarUrl,
                  }
                : null,
            fluxer: req.session.fluxer
                ? {
                      id: req.session.fluxer.id,
                      username: req.session.fluxer.username,
                      avatarUrl: req.session.fluxer.avatarUrl,
                  }
                : null,
            isOwner: isOwner(req),
        };
        res.json(response);
    });

    router.post('/logout', (req, res) => {
        req.session.destroy((err) => {
            if (err) {
                logger.error('Session destroy failed:', err);
                res.status(500).json({ error: 'Logout failed' });
                return;
            }
            res.status(204).end();
        });
    });
}

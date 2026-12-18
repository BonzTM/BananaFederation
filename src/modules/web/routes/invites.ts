import { RELAY_PERMISSIONS } from '../../../core/platforms/permissions';
import { platformId } from '../../../core/config/config';
import { Router, type Request, type Response } from 'express';
import { DISCORD_APP_ID, FLUXER_APP_ID } from '../../../core/config/env';
import {
    generateDiscordBotInviteLink,
    generateFluxerBotInviteLink,
} from '../../../core/platforms/generateBotInvite';
import type { InviteLinkResponse } from '../types';

const BOT_PERMISSIONS = RELAY_PERMISSIONS;

const router: Router = Router();

router.get('/invite-link', inviteLink);

function inviteLink(req: Request, res: Response) {
    const { platform, guildId } = req.query;
    if (platform !== 'discord' && platform !== 'fluxer') {
        res.status(400).json({ error: 'platform must be discord or fluxer' });
        return;
    }
    if (
        guildId !== undefined &&
        (typeof guildId !== 'string' || !platformId.test(guildId))
    ) {
        res.status(400).json({ error: 'guildId must contain 15 to 25 digits' });
        return;
    }

    const url =
        platform === 'discord'
            ? generateDiscordBotInviteLink(
                  DISCORD_APP_ID,
                  BOT_PERMISSIONS,
                  guildId
              )
            : generateFluxerBotInviteLink(
                  FLUXER_APP_ID,
                  BOT_PERMISSIONS,
                  guildId
              );

    const response: InviteLinkResponse = { url };
    res.json(response);
}

export default router;

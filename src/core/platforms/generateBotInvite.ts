import { FLUXER_BASE_URL } from '../config/env';

export const generateDiscordBotInviteLink = (
    clientId: string,
    permissions: string,
    guildId?: string
) => {
    let url = `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=${permissions}&integration_type=0&scope=bot`;
    if (guildId) {
        url += `&guild_id=${encodeURIComponent(guildId)}&disable_guild_select=true`;
    }
    return url;
};

export const fluxerWebBase =
    FLUXER_BASE_URL?.replace(/\/$/, '') || 'https://web.fluxer.app';

export const generateFluxerBotInviteLink = (
    clientId: string,
    permissions: string,
    guildId?: string
) => {
    let url = `${fluxerWebBase}/oauth2/authorize?client_id=${clientId}&scope=bot&permissions=${permissions}`;
    if (guildId) {
        url += `&guild_id=${encodeURIComponent(guildId)}&disable_guild_select=true`;
    }
    return url;
};

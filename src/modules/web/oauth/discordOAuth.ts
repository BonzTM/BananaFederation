import { providerJson, tokenFrom, identityFrom } from './provider';
import { PermissionsBitField } from 'discord.js';
import {
    DISCORD_APP_ID,
    DISCORD_CLIENT_SECRET,
    WEB_PUBLIC_URL,
} from '../../../core/config/env';
import type { StoredGuild, StoredIdentity } from '../session';

const API_BASE = 'https://discord.com/api/v10';
const SCOPES = 'identify guilds';

export const REDIRECT_URI = `${WEB_PUBLIC_URL}/api/auth/discord/callback`;

export function buildAuthorizeUrl(state: string): string {
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', DISCORD_APP_ID);
    url.searchParams.set('redirect_uri', REDIRECT_URI);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', SCOPES);
    url.searchParams.set('state', state);
    return url.toString();
}

async function exchangeCode(code: string): Promise<string> {
    const data = await providerJson(`${API_BASE}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: DISCORD_APP_ID,
            client_secret: DISCORD_CLIENT_SECRET,
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT_URI,
        }),
    });
    return tokenFrom(data);
}

export async function completeLogin(code: string): Promise<StoredIdentity> {
    const accessToken = await exchangeCode(code);
    const authHeader = { Authorization: `Bearer ${accessToken}` };

    const [userRes, guildsRes] = await Promise.all([
        providerJson(`${API_BASE}/users/@me`, { headers: authHeader }),
        providerJson(`${API_BASE}/users/@me/guilds`, { headers: authHeader }),
    ]);

    return identityFrom(
        userRes,
        guildsRes,
        'https://cdn.discordapp.com',
        'png'
    );
}

export function guildPermissions(guild: StoredGuild): PermissionsBitField {
    return new PermissionsBitField(BigInt(guild.permissions));
}

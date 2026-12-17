import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import type { IdentityPorts, MemberState, UserInfo } from '../modules/identity';
import type { Side } from '../modules/identity';
import { type RelayPayloads } from './relayPayloads';

export class RelayIdentityPorts implements IdentityPorts {
    constructor(private readonly shared: RelayPayloads) {}
    private readonly up = this.shared.up;
    private readonly fluxer = this.shared.fluxer.bind(this.shared);

    async sendDm(side: Side, userId: string, text: string): Promise<void> {
        if (side === 'discord') {
            const user = await this.up.discordClient.users.fetch(userId);
            await user.send({ content: text, allowedMentions: { parse: [] } });
            return;
        }
        const user = await this.fluxer().users.fetch(userId);
        await user.send({ content: text });
    }

    async userInfo(side: Side, userId: string): Promise<UserInfo> {
        if (side === 'discord') {
            const user = await this.up.discordClient.users.fetch(userId);
            return {
                id: user.id,
                username: user.username,
                displayName: user.globalName,
            };
        }
        const user = await this.fluxer().users.fetch(userId);
        // Fluxer keeps legacy discriminators; all zeros means none.
        const tag = /^0*$/.test(user.discriminator)
            ? ''
            : `#${user.discriminator}`;
        return {
            id: user.id,
            username: `${user.username}${tag}`,
            displayName: user.globalName,
        };
    }

    async discordMember(
        guildId: string,
        userId: string
    ): Promise<MemberState | null> {
        const guild = await this.up.discordClient.guilds.fetch(guildId);
        try {
            const member = await guild.members.fetch({
                user: userId,
                force: true,
            });
            return {
                roleIds: [...member.roles.cache.keys()].filter(
                    (id) => id !== guildId
                ),
                nick: member.nickname,
                timeoutUntil:
                    member.communicationDisabledUntil?.toISOString() ?? null,
            };
        } catch (error) {
            const unknown =
                error instanceof DiscordAPIError &&
                (error.code === RESTJSONErrorCodes.UnknownMember ||
                    error.code === RESTJSONErrorCodes.UnknownUser);
            if (unknown) return null;
            throw error;
        }
    }

    async fluxerMember(
        guildId: string,
        userId: string
    ): Promise<MemberState | null> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        try {
            const member = await guild.fetchMember(userId);
            return {
                roleIds: [...member.roles.roleIds],
                nick: member.nick,
                timeoutUntil:
                    member.communicationDisabledUntil?.toISOString() ?? null,
            };
        } catch (error) {
            if ((error as { statusCode?: unknown }).statusCode === 404) {
                return null;
            }
            throw error;
        }
    }

    async setFluxerMemberRoles(
        guildId: string,
        userId: string,
        roleIds: string[]
    ): Promise<void> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        const member = await guild.fetchMember(userId);
        await member.roles.set(roleIds);
    }

    async setFluxerMemberNick(
        guildId: string,
        userId: string,
        nick: string | null
    ): Promise<void> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        const member = await guild.fetchMember(userId);
        await member.edit({ nick });
    }

    async discordBanned(guildId: string, userId: string): Promise<boolean> {
        const guild = await this.up.discordClient.guilds.fetch(guildId);
        try {
            await guild.bans.fetch({ user: userId, force: true });
            return true;
        } catch (error) {
            const unknown =
                error instanceof DiscordAPIError &&
                error.code === RESTJSONErrorCodes.UnknownBan;
            if (unknown) return false;
            throw error;
        }
    }

    async banFluxerMember(
        guildId: string,
        userId: string,
        reason: string
    ): Promise<void> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        await guild.ban(userId, { reason });
    }

    async fluxerBanReason(
        guildId: string,
        userId: string
    ): Promise<string | null> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        const bans = await guild.fetchBans();
        const ban = bans.find((b) => b.user.id === userId);
        return ban ? (ban.reason ?? '') : null;
    }

    async unbanFluxerMember(guildId: string, userId: string): Promise<void> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        await guild.unban(userId, 'Unbanned on Discord');
    }

    /** Fluxer takes the end as communication_disabled_until (ISO time). */
    async setFluxerTimeout(
        guildId: string,
        userId: string,
        until: string | null
    ): Promise<void> {
        const guild = await this.fluxer().guilds.fetch(guildId);
        const member = await guild.fetchMember(userId);
        await member.edit({
            communicationDisabledUntil: until,
            timeoutReason: until ? 'Timed out on Discord' : null,
        });
    }
}

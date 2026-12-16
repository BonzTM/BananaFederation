import type { GuildLink } from '../db/entities/GuildLink';
import type { StoredGuild } from './session';
import type { GuildsResponse, GuildSummary } from './types';

interface Side {
    managed: ReadonlyMap<string, StoredGuild>;
    live: Pick<ReadonlyMap<string, { name: string }>, 'get'> | undefined;
}

/** Use the first record for each ID, as the individual permission checks do. */
export function managedGuilds(
    guilds: readonly StoredGuild[],
    allowed: (guild: StoredGuild) => boolean
) {
    const byId = new Map<string, StoredGuild>();
    for (const guild of guilds) {
        const { id } = guild;
        if (!byId.has(id)) byId.set(id, guild);
    }
    for (const [id, guild] of byId) {
        if (!allowed(guild)) byId.delete(id);
    }
    return byId;
}

function summary(side: Side, id: string): GuildSummary {
    const guild = side.managed.get(id);
    const live = side.live?.get(id);
    return {
        id,
        name: guild?.name ?? live?.name ?? id,
        icon: guild?.icon ?? null,
        botPresent: !!live,
    };
}

function unlinked(side: Side, linked: Set<string>) {
    const result: GuildSummary[] = [];
    for (const id of side.managed.keys()) {
        if (!linked.has(id)) result.push(summary(side, id));
    }
    return result;
}

export function guildList(
    links: readonly GuildLink[],
    discord: Side,
    fluxer: Side
): GuildsResponse {
    const discordIds = new Set<string>();
    const fluxerIds = new Set<string>();
    const linkedPairs: GuildsResponse['linkedPairs'] = [];
    for (const { id, discordGuildId, fluxerGuildId } of links) {
        if (
            !discord.managed.has(discordGuildId) &&
            !fluxer.managed.has(fluxerGuildId)
        )
            continue;
        discordIds.add(discordGuildId);
        fluxerIds.add(fluxerGuildId);
        linkedPairs.push({
            guildLinkId: id,
            discord: summary(discord, discordGuildId),
            fluxer: summary(fluxer, fluxerGuildId),
        });
    }
    return {
        linkedPairs,
        unlinkedDiscordGuilds: unlinked(discord, discordIds),
        unlinkedFluxerGuilds: unlinked(fluxer, fluxerIds),
    };
}

import {
    ChannelType as DiscordChannelType,
    TextChannel as DiscordTextChannel,
} from 'discord.js';
import { ChannelType as FluxerChannelType } from '@fluxerjs/core';
import { linkedIds, type GuildLink } from '../../links';
import type { Dependencies } from './linkRoutes';
import type { UnlinkedChannelSummary } from '../types';

function byPosition(a: UnlinkedChannelSummary, b: UnlinkedChannelSummary) {
    return (
        (a.categoryPosition ?? -1) - (b.categoryPosition ?? -1) ||
        a.position - b.position
    );
}

function discordText({ discordClient }: Dependencies, link: GuildLink) {
    const discordGuild = discordClient.guilds.cache.get(link.discordGuildId);
    if (!discordGuild) return [];
    return [...discordGuild.channels.cache.values()]
        .filter(
            (c): c is DiscordTextChannel =>
                c.type === DiscordChannelType.GuildText
        )
        .map((c) => {
            const category = c.parentId
                ? discordGuild.channels.cache.get(c.parentId)
                : null;
            const categoryPosition =
                category && category.type === DiscordChannelType.GuildCategory
                    ? category.position
                    : null;
            return {
                id: c.id,
                name: c.name,
                categoryId: c.parentId ?? null,
                categoryName: category?.name ?? null,
                position: c.position,
                categoryPosition,
            };
        })
        .sort(byPosition);
}

async function fluxerText({ fluxerClientRef }: Dependencies, link: GuildLink) {
    const fluxerGuild = fluxerClientRef.current?.guilds.get(link.fluxerGuildId);

    if (!fluxerGuild) return [];
    return (await fluxerGuild.fetchChannels())
        .filter((c) => c.isTextBased())
        .map((c) => {
            const category = c.parentId
                ? fluxerGuild.channels.get(c.parentId)
                : null;
            const categoryPosition: number =
                category && category.type === FluxerChannelType.GuildCategory
                    ? (category.position ?? -1)
                    : -1;
            return {
                id: c.id,
                name: c.name ?? '',
                categoryId: c.parentId ?? null,
                categoryName: category?.name ?? null,
                position: c.position ?? -1,
                categoryPosition,
            };
        })
        .sort(byPosition);
}

export async function channelState(deps: Dependencies, link: GuildLink) {
    const channelLinks = await deps.linkService.getChannelLinksForDiscordGuild(
        link.discordGuildId
    );
    const discordChannels = discordText(deps, link);
    const fluxerChannels = await fluxerText(deps, link);
    const { linkedDiscordIds, linkedFluxerIds } = linkedIds(channelLinks);
    return {
        channelLinks,
        discordChannels,
        fluxerChannels,
        unlinkedDiscordChannels: discordChannels.filter(
            (c) => !linkedDiscordIds.has(c.id)
        ),
        unlinkedFluxerChannels: fluxerChannels.filter(
            (c) => !linkedFluxerIds.has(c.id)
        ),
    };
}

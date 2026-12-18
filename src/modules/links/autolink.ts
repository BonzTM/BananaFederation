import type Logger from '../../core/logger/logger';
import type { LinkWebhooks } from './linkWebhooks';
import type { LinkService } from './LinkService';
import { linkChannel } from './linkChannel';
import type { MatchProposal } from './channelMatcher';
import type { GuildLink } from './db/entities/GuildLink';
import type { ChannelLink } from './db/entities/ChannelLink';
export function linkedIds(existingLinks: ChannelLink[]) {
    const linkedDiscordIds = new Set(
        existingLinks.map((l) => l.discordChannelId)
    );
    const linkedFluxerIds = new Set(
        existingLinks.map((l) => l.fluxerChannelId)
    );
    return { linkedDiscordIds, linkedFluxerIds };
}

export async function executeProposals(
    webhookService: LinkWebhooks,
    linkService: LinkService,
    guildLink: GuildLink,
    proposals: MatchProposal[],
    logger: Pick<typeof Logger, 'error'>,
    describeFailure: (proposal: MatchProposal, error: unknown) => string
) {
    const results: { proposal: MatchProposal; error?: string }[] = [];
    for (const proposal of proposals) {
        try {
            await linkChannel(
                webhookService,
                linkService,
                {
                    guildLinkId: guildLink.id,
                    discordChannelId: proposal.discord.id,
                    fluxerChannelId: proposal.fluxer.id,
                },
                logger
            );
            results.push({ proposal });
        } catch (error) {
            results.push({ proposal, error: describeFailure(proposal, error) });
        }
    }
    return results;
}

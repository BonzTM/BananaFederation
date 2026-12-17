import type { LinkWebhooks } from '../linkWebhooks';
import type { LinkService } from '../LinkService';
import { relayWebhookName } from '../../../core/platforms/relayWebhookName';
import type { ChannelInfo, MatchProposal } from '../channelMatcher';
import type { GuildLink } from '../db/entities/GuildLink';
import type { ChannelLink } from '../db/entities/ChannelLink';
import { chunkDescriptionLines } from '../../../core/commands/embeds';

export function linkedIds(existingLinks: ChannelLink[]) {
    const linkedDiscordIds = new Set(
        existingLinks.map((l) => l.discordChannelId)
    );
    const linkedFluxerIds = new Set(
        existingLinks.map((l) => l.fluxerChannelId)
    );
    return { linkedDiscordIds, linkedFluxerIds };
}

export function proposalPages(
    proposals: MatchProposal[],
    discordTextChannels: ChannelInfo[],
    fluxerTextChannels: ChannelInfo[],
    COMMAND_PREFIX: string
) {
    const lines = proposals.map(
        (p) =>
            `> \`#${p.discord.name}\` ↔ \`#${p.fluxer.name}\` (${Math.round(p.score * 100)}% match)`
    );
    const unmatchedDiscord = discordTextChannels.length - proposals.length;
    const unmatchedFluxer = fluxerTextChannels.length - proposals.length;
    const unmatchedTotal = unmatchedDiscord + unmatchedFluxer;

    const headerLine = `${proposals.length} proposal${proposals.length !== 1 ? 's' : ''} found`;
    const footerLines = [
        unmatchedTotal > 0
            ? `${unmatchedTotal} channel${unmatchedTotal !== 1 ? 's' : ''} had no confident match.`
            : 'All unlinked channels were matched.',
        `Run \`${COMMAND_PREFIX}autolink confirm\` to link all proposals.`,
    ];
    const chunks = chunkDescriptionLines(lines, '\n');
    return chunks.map((chunk, i) => {
        const parts: string[] = [];
        if (i === 0) parts.push(headerLine, '');
        parts.push(...chunk);
        if (i === chunks.length - 1) parts.push('', ...footerLines);
        return parts.join('\n');
    });
}

async function linkProposal(
    webhookService: LinkWebhooks,
    linkService: LinkService,
    guildLink: GuildLink,
    proposal: MatchProposal
) {
    const discordWebhook = await webhookService.createDiscordWebhook(
        proposal.discord.id,
        relayWebhookName('discord', proposal.discord.id)
    );
    const fluxerWebhook = await webhookService.createFluxerWebhook(
        proposal.fluxer.id,
        relayWebhookName('fluxer', proposal.fluxer.id)
    );
    await linkService.createChannelLink({
        guildLinkId: guildLink.id,
        discordChannelId: proposal.discord.id,
        fluxerChannelId: proposal.fluxer.id,
        discordWebhookId: discordWebhook.id,
        discordWebhookToken: discordWebhook.token,
        fluxerWebhookId: fluxerWebhook.id,
        fluxerWebhookToken: fluxerWebhook.token,
    });
}

export async function executeProposals(
    webhookService: LinkWebhooks,
    linkService: LinkService,
    guildLink: GuildLink,
    proposals: MatchProposal[],
    logger: Pick<typeof import('../../../core/logger/logger').default, 'error'>
) {
    // Execute all proposed links
    let successCount = 0;
    const errors: string[] = [];

    for (const proposal of proposals) {
        try {
            await linkProposal(
                webhookService,
                linkService,
                guildLink,
                proposal
            );
            successCount++;
        } catch (err: unknown) {
            logger.error(
                `Autolink failed for #${proposal.discord.name} ↔ #${proposal.fluxer.name}:`,
                err
            );
            errors.push(
                `\`#${proposal.discord.name}\` ↔ \`#${proposal.fluxer.name}\`: ${(err as Error).message}`
            );
        }
    }

    const summaryLine = `Successfully linked **${successCount}** of **${proposals.length}** proposed channel pair${proposals.length !== 1 ? 's' : ''}.`;
    return { summaryLine, errors };
}

export function failurePages(errors: string[], summaryLine: string) {
    const errorLines = errors.map((e) => `> ${e}`);
    const chunks = chunkDescriptionLines(errorLines, '\n');
    return chunks.map((chunk, i) => {
        const parts: string[] = [];
        if (i === 0) parts.push(summaryLine, '', 'Failures:');
        parts.push(...chunk);
        return parts.join('\n');
    });
}

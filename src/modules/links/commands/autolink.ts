import type Logger from '../../../core/logger/logger';
import type { LinkWebhooks } from '../linkWebhooks';
import type { LinkService } from '../LinkService';
import { executeProposals as linkProposals } from '../autolink';
import type { ChannelInfo, MatchProposal } from '../channelMatcher';
import type { GuildLink } from '../db/entities/GuildLink';
export { linkedIds } from '../autolink';
import { chunkDescriptionLines } from '../../../core/commands/embeds';

export function proposalPages(
    proposals: MatchProposal[],
    discordTextChannels: ChannelInfo[],
    fluxerTextChannels: ChannelInfo[],
    prefix: string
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
        `Run \`${prefix}autolink confirm\` to link all proposals.`,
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

export async function executeProposals(
    webhookService: LinkWebhooks,
    linkService: LinkService,
    guildLink: GuildLink,
    proposals: MatchProposal[],
    logger: Pick<typeof Logger, 'error'>
) {
    const results = await linkProposals(
        webhookService,
        linkService,
        guildLink,
        proposals,
        logger,
        (proposal, err) => {
            logger.error(
                `Autolink failed for #${proposal.discord.name} ↔ #${proposal.fluxer.name}:`,
                err
            );
            return `\`#${proposal.discord.name}\` ↔ \`#${proposal.fluxer.name}\`: ${(err as Error).message}`;
        }
    );
    const errors = results.flatMap((r) => (r.error ? [r.error] : []));
    const successCount = results.length - errors.length;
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

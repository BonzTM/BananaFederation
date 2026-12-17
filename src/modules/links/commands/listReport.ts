import { chunkDescriptionLines } from '../../../core/commands/embeds';

export function channelLine(
    localId: string,
    remoteId: string,
    remoteName: string,
    remoteUrl: string,
    linkId: string,
    showLinkId: boolean
) {
    const suffix = showLinkId ? ` | \`${linkId}\`` : '';
    return `<#${localId}> ←→ [#${remoteName}](${remoteUrl})${suffix}\n  └ \`${localId}\` · \`${remoteId}\``;
}

export function listReport(title: string, lines: string[]) {
    if (lines.length === 0)
        return [{ title, description: '*(no channel links)*' }];
    const chunks = chunkDescriptionLines(lines);
    return chunks.map((chunk, i) => ({
        title: i === 0 ? title : null,
        description: chunk.join('\n\n'),
    }));
}

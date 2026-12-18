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

const messageLimit = 10;
const embedLimit = 10;
// One extra embed tells us whether to replace the last batch with a warning.
export const reportLookahead = messageLimit * embedLimit + 1;

// List embeds only use titles, descriptions and a footer.
type ListEmbed = {
    toJSON(): {
        title?: string | null;
        description?: string | null;
        footer?: { text: string } | null;
    };
};

export async function sendList<T extends ListEmbed>(
    embeds: T[],
    send: (payload: { embeds: T[] }) => Promise<unknown>,
    truncated: () => T
) {
    let next = 0;
    for (
        let message = 1;
        message <= messageLimit && next < embeds.length;
        message++
    ) {
        const batch: T[] = [];
        let length = 0;
        for (let i = 0; i < embedLimit && next < embeds.length; i++) {
            const embed = embeds[next];
            const { title, description, footer } = embed.toJSON();
            const size =
                (title?.length ?? 0) +
                (description?.length ?? 0) +
                (footer?.text.length ?? 0);
            if (length + size > 6000) break;
            batch.push(embed);
            length += size;
            next++;
        }
        if (
            !batch.length ||
            (message === messageLimit && next < embeds.length)
        ) {
            await send({ embeds: [truncated()] });
            return;
        }
        await send({ embeds: batch });
    }
}
export const truncatedList = `List truncated at ${messageLimit} messages. Some links are omitted.`;

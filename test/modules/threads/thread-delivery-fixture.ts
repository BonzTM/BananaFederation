import type { ThreadReply } from '../../../src/modules/threads/threadRecovery';
import type { ThreadRelayStore } from '../../../src/modules/threads/store';

export function deliveryFixture(
    store: Pick<ThreadRelayStore, 'saveThreadMessage'>
) {
    const receipts = new Map<string, string>();
    return {
        async deliver({ from, pair, sourceId, send, now }: ThreadReply) {
            const key = from + sourceId;
            const copyId = receipts.get(key) ?? (await send());
            receipts.set(key, copyId);
            await store.saveThreadMessage(
                {
                    guildLinkId: pair.guildLinkId,
                    discordThreadId: pair.discordId,
                    fluxerThreadId: pair.fluxerId,
                    discordMessageId: from === 'discord' ? sourceId : copyId,
                    fluxerMessageId: from === 'fluxer' ? sourceId : copyId,
                },
                now
            );
            receipts.delete(key);
        },
    };
}

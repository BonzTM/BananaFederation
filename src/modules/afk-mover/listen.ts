import { Events, type Client } from '@fluxerjs/core';
import type { VoiceTracker } from './tracker';

/**
 * Feeds a Fluxer client's voice events to the tracker. Call it before
 * login: the community snapshots arrive during login, before the add-ons
 * start. A restarted client replaces the old one, whose late events are
 * then ignored. The bridge runs one shard, so a shard event covers every
 * community.
 */
export function createVoiceListener(
    tracker: VoiceTracker
): (client: Client) => void {
    let current: Client | null = null;
    return (client) => {
        current = client;
        tracker.reset(false);
        const only =
            <A extends unknown[]>(fn: (...args: A) => void) =>
            (...args: A) => {
                if (current === client) fn(...args);
            };
        client.on(
            Events.ShardReady,
            only(() => tracker.reset(true))
        );
        client.on(
            Events.ShardResumed,
            only(() => tracker.resumed())
        );
        client.on(
            Events.ShardDisconnect,
            only(() => tracker.disconnected())
        );
        client.on(
            Events.VoiceStatesSync,
            only((data) => tracker.sync(data.guildId, data.voiceStates))
        );
        client.on(
            Events.VoiceStateUpdate,
            only((state) => tracker.apply(state))
        );
        const gone = only((guild: { id: string }) =>
            tracker.clearGuild(guild.id)
        );
        client.on(Events.GuildUnavailable, gone);
        client.on(Events.GuildDelete, gone);
    };
}

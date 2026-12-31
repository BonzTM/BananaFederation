import type { AfkConfig } from '../../core/config/modules';

type Limits = Omit<AfkConfig, 'dryRun'>;

/** The parts of a Fluxer voice state the rule reads. */
export interface VoiceFlags {
    readonly mute: boolean;
    readonly deaf: boolean;
    readonly selfMute: boolean;
    readonly selfDeaf: boolean;
    readonly selfVideo: boolean;
    readonly selfStream: boolean;
    /** True while this connection watches at least one stream. */
    readonly watching: boolean;
}

/** One member in voice, as the tracker reports them. */
export interface VoiceMember {
    readonly guildId: string;
    readonly userId: string;
    /** When every connection became idle; null while any is active. */
    readonly idleSince: number | null;
    /** The channel of each live connection. */
    readonly channelIds: readonly string[];
}

/** Muted or deafened, sending no video and watching no stream. */
export function isIdle(flags: VoiceFlags): boolean {
    const silent = flags.mute || flags.deaf || flags.selfMute || flags.selfDeaf;
    const showing = flags.selfStream || flags.selfVideo;
    return silent && !showing && !flags.watching;
}

/**
 * Whether a member may be moved now. A move takes every connection of the
 * member along, so one in an excluded channel keeps them all in place.
 */
export function isDue(
    member: VoiceMember,
    settings: Limits,
    now: number
): boolean {
    if (member.idleSince === null) return false;
    if (now - member.idleSince < settings.timeoutMs) return false;
    const outside = member.channelIds.filter((id) => id !== settings.channelId);
    return (
        outside.length > 0 &&
        !outside.some((id) => settings.excludedChannels.has(id))
    );
}

/** The members of one community to move now, longest idle first. */
export function dueMembers(
    members: Iterable<VoiceMember>,
    guildId: string,
    settings: Limits,
    now: number
): VoiceMember[] {
    return [...members]
        .filter((m) => m.guildId === guildId && isDue(m, settings, now))
        .sort((a, b) => (a.idleSince ?? now) - (b.idleSince ?? now));
}

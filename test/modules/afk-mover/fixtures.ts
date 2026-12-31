export const GUILD = '450000000000000001';
export const AFK = '450000000000000002';
export const ROOM = '450000000000000003';
export const OTHER = '450000000000000004';
export const USER = '450000000000000005';
export const MINUTE = 60_000;
export const TIMEOUT = 15 * MINUTE;

/** A raw voice state: muted and doing nothing else, unless changed. */
export function voice(changes: Record<string, unknown> = {}) {
    return {
        guild_id: GUILD,
        channel_id: ROOM,
        user_id: USER,
        connection_id: 'c1',
        mute: false,
        deaf: false,
        self_mute: true,
        self_deaf: false,
        self_video: false,
        self_stream: false,
        viewer_stream_keys: [],
        ...changes,
    };
}

export function clock(start = 1_700_000_000_000) {
    let at = start;
    return { now: () => at, advance: (ms: number) => void (at += ms) };
}

import { z } from 'zod';
import { isIdle, type VoiceMember } from './rule';

/** How long a closed connection's version is kept, to drop late updates. */
export const CLOSED_CONNECTION_TTL_MS = 5 * 60_000;
/** Stands in for a missing connection ID. Real IDs are never empty. */
const NO_CONNECTION = '';

/**
 * Every field the rule reads is required. A payload without one is
 * rejected, so a format change can only stop moves, never cause them.
 */
const voiceState = z
    .object({
        guild_id: z.string().nullish(),
        channel_id: z.string().nullable(),
        user_id: z.string(),
        connection_id: z.string().nullish(),
        mute: z.boolean(),
        deaf: z.boolean(),
        self_mute: z.boolean(),
        self_deaf: z.boolean(),
        self_video: z.boolean(),
        self_stream: z.boolean(),
        viewer_stream_keys: z.array(z.string()).nullable(),
        version: z.number().optional(),
    })
    .transform((v) => ({
        guildId: v.guild_id ?? null,
        channelId: v.channel_id,
        userId: v.user_id,
        connectionId: v.connection_id || NO_CONNECTION,
        version: v.version,
        idle: isIdle({
            mute: v.mute,
            deaf: v.deaf,
            selfMute: v.self_mute,
            selfDeaf: v.self_deaf,
            selfVideo: v.self_video,
            selfStream: v.self_stream,
            watching: !!v.viewer_stream_keys?.length,
        }),
    }));
type VoiceState = z.output<typeof voiceState>;
const identity = z.object({ user_id: z.string() });

interface Connection {
    /** Null once the connection left voice. */
    channelId: string | null;
    idle: boolean;
    version: number | undefined;
    at: number;
}

interface Member {
    readonly guildId: string;
    readonly userId: string;
    readonly connections: Map<string, Connection>;
    idleSince: number | null;
}

const live = (member: Member) =>
    [...member.connections.values()].filter((c) => c.channelId !== null);

const isStale = (known: Connection | undefined, next: VoiceState) =>
    known?.version !== undefined &&
    next.version !== undefined &&
    next.version < known.version;

/**
 * Who is in Fluxer voice and since when they are idle. Kept in memory
 * only. Every snapshot and every reconnect starts the timers again, so
 * nobody is moved on what was true before a gap.
 */
export class VoiceTracker {
    private readonly guilds = new Map<string, Map<string, Member>>();
    private connected = false;
    private unreadable = 0;

    constructor(private readonly now: () => number) {}

    /** False while the gateway is down and the states may be outdated. */
    get ready(): boolean {
        return this.connected;
    }

    /** A new gateway session. Its community snapshots follow. */
    reset(connected: boolean): void {
        this.guilds.clear();
        this.connected = connected;
    }

    disconnected(): void {
        this.connected = false;
    }

    /** The session continues. Missed updates were replayed before this. */
    resumed(): void {
        this.connected = true;
        for (const members of this.guilds.values())
            for (const member of members.values()) this.restartMember(member);
    }

    /** Replaces a community's states with a snapshot. */
    sync(guildId: string, states: readonly unknown[]): void {
        this.guilds.delete(guildId);
        for (const state of states) this.read(state, guildId);
    }

    /** One voice state update. */
    apply(state: unknown): void {
        this.read(state, null);
    }

    clearGuild(guildId: string): void {
        this.guilds.delete(guildId);
    }

    /** Starts a member's timer again, if it runs. */
    restart(guildId: string, userId: string): void {
        const member = this.guilds.get(guildId)?.get(userId);
        if (member) this.restartMember(member);
    }

    /** Drops a member until Fluxer reports them again. */
    forget(guildId: string, userId: string): void {
        this.guilds.get(guildId)?.delete(userId);
    }

    get(guildId: string, userId: string): VoiceMember | null {
        const member = this.guilds.get(guildId)?.get(userId);
        return member ? view(member) : null;
    }

    members(guildId: string): VoiceMember[] {
        return [...(this.guilds.get(guildId)?.values() ?? [])].map(view);
    }

    /** Forgets connections that closed a while ago. */
    prune(): void {
        const before = this.now() - CLOSED_CONNECTION_TTL_MS;
        for (const members of this.guilds.values()) {
            for (const [userId, member] of members) {
                for (const [id, c] of member.connections)
                    if (c.channelId === null && c.at <= before)
                        member.connections.delete(id);
                if (!member.connections.size) members.delete(userId);
            }
        }
    }

    /** Rejected voice states since the last call. */
    takeUnreadable(): number {
        const count = this.unreadable;
        this.unreadable = 0;
        return count;
    }

    private read(raw: unknown, snapshotGuild: string | null): void {
        const parsed = voiceState.safeParse(raw);
        if (!parsed.success) {
            this.reject(raw);
            return;
        }
        const guildId = snapshotGuild ?? parsed.data.guildId;
        // A private call has no community.
        if (guildId) this.store(guildId, parsed.data);
    }

    /** Without a readable state, the member's old one proves nothing. */
    private reject(raw: unknown): void {
        this.unreadable++;
        const who = identity.safeParse(raw);
        if (!who.success) return;
        for (const members of this.guilds.values())
            members.delete(who.data.user_id);
    }

    private store(guildId: string, state: VoiceState): void {
        const member = this.memberOf(guildId, state.userId);
        const known = member.connections.get(state.connectionId);
        if (isStale(known, state)) return;
        if (state.channelId === null && state.connectionId === NO_CONNECTION)
            for (const c of member.connections.values()) c.channelId = null;
        member.connections.set(state.connectionId, {
            channelId: state.channelId,
            idle: state.idle,
            version: state.version ?? known?.version,
            at: this.now(),
        });
        const arrived =
            state.channelId !== null && state.channelId !== known?.channelId;
        this.updateTimer(member, arrived);
    }

    private memberOf(guildId: string, userId: string): Member {
        const members = this.guilds.get(guildId) ?? new Map<string, Member>();
        this.guilds.set(guildId, members);
        const member = members.get(userId) ?? {
            guildId,
            userId,
            connections: new Map<string, Connection>(),
            idleSince: null,
        };
        members.set(userId, member);
        return member;
    }

    /**
     * The timer runs while every live connection is idle. Joining or
     * changing a channel starts it again: the member was there to do it,
     * and someone who leaves the AFK channel must not be sent straight back.
     */
    private updateTimer(member: Member, arrived: boolean): void {
        const connections = live(member);
        const idle = connections.length > 0 && connections.every((c) => c.idle);
        if (!idle) member.idleSince = null;
        else if (member.idleSince === null || arrived)
            member.idleSince = this.now();
    }

    private restartMember(member: Member): void {
        if (member.idleSince !== null) member.idleSince = this.now();
    }
}

function view(member: Member): VoiceMember {
    return {
        guildId: member.guildId,
        userId: member.userId,
        idleSince: member.idleSince,
        channelIds: live(member).map((c) => c.channelId as string),
    };
}

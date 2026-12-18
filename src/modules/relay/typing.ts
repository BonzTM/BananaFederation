// Both indicators expire in ten seconds. See installation.md for sources.
const DISCORD_INTERVAL_MS = 8_000;
const FLUXER_INTERVAL_MS = 8_000;
// A new link starts relaying typing once a remembered miss expires.
const MISS_TTL_MS = 30_000;
const MAX_CHANNELS = 512;

interface TypingEvent {
    channelId: string;
    userId: string;
    selfId?: string;
    guildId?: string | null;
    source: () => Promise<{ bot: boolean | null; relayed: boolean }>;
}

interface TypingPorts {
    destination: 'discord' | 'fluxer';
    now: () => number;
    lookup: (id: string) => Promise<string | null>;
    guard: {
        isFluxerApiBlocked(): boolean;
        isFluxerApiBlockError(error: unknown): boolean;
        markFluxerApiBlocked(): void;
    };
    resolve: (id: string) => Promise<{ sendTyping(): Promise<void> } | null>;
    debug: (message: string) => void;
    count: (outcome: 'sent' | 'throttled') => void;
}

// Fixed TTL keeps insertion order equal to expiry order. Drop new work at
// capacity instead of evicting a live reservation and allowing a burst.
function reserve(
    entries: Map<string, number>,
    id: string,
    now: number,
    ttl: number
) {
    for (const [key, until] of entries) {
        if (until > now) break;
        entries.delete(key);
    }
    if (entries.has(id) || entries.size >= MAX_CHANNELS) return false;
    entries.set(id, now + ttl);
    return true;
}

function destinationThrottle(ports: TypingPorts) {
    const sends = new Map<string, number>();
    const interval =
        ports.destination === 'discord'
            ? DISCORD_INTERVAL_MS
            : FLUXER_INTERVAL_MS;
    return async (key: string, event: TypingEvent) => {
        const start = ports.now();
        if (!reserve(sends, key, start, interval)) {
            ports.count('throttled');
            return;
        }
        const source = await event.source();
        if (source.bot !== false || !source.relayed) {
            if (sends.get(key) === start + interval) sends.delete(key);
            return;
        }
        if (ports.guard.isFluxerApiBlocked()) return;
        const channel = await ports.resolve(key);
        if (!channel || ports.guard.isFluxerApiBlocked()) return;
        // Drop stale resolutions. Start the full interval at the actual send.
        const now = ports.now();
        if (now >= start + interval) return;
        sends.delete(key);
        sends.set(key, now + interval);
        await channel.sendTyping();
        ports.count('sent');
    };
}

export function createTypingRelay(ports: TypingPorts) {
    const misses = new Map<string, number>();
    const failures = new Map<string, number>();
    const deliver = destinationThrottle(ports);
    const { guard } = ports;
    return async (event: TypingEvent) => {
        const { channelId, guildId, userId, selfId } = event;
        if (!guildId || !channelId || !userId || userId === selfId) return;
        if (guard.isFluxerApiBlocked()) return;
        const until = misses.get(channelId);
        if (until !== undefined && until > ports.now()) return;
        let key = 'source:' + channelId;
        try {
            const target = await ports.lookup(channelId);
            if (!target) {
                reserve(misses, channelId, ports.now(), MISS_TTL_MS);
                return;
            }
            if (guard.isFluxerApiBlocked()) return;
            key = target;
            await deliver(target, event);
        } catch (error) {
            if (guard.isFluxerApiBlockError(error))
                guard.markFluxerApiBlocked();
            if (reserve(failures, key, ports.now(), 60_000)) {
                ports.debug(
                    `Typing relay to ${ports.destination} failed for channel ${key}`
                );
            }
        }
    };
}

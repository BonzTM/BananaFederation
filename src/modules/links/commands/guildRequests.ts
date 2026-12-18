import { randomInt } from 'node:crypto';

type Platform = 'Discord' | 'Fluxer';
type Request = {
    platform: Platform;
    source: string;
    target: string;
    expires: number;
};
const lifetime = 10 * 60 * 1000;
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function parseGuildCode(input: string) {
    const trimmed = input.trim();
    if (!/^[a-zA-Z2-9]{8}$/.test(trimmed)) return null;
    const code = trimmed.toUpperCase();
    return [...code].every((character) => alphabet.includes(character))
        ? code
        : null;
}

function generateCode() {
    return Array.from(
        { length: 8 },
        () => alphabet[randomInt(alphabet.length)]
    ).join('');
}

export class GuildRequests {
    private readonly pending = new Map<string, Request>();
    private readonly failures = new Map<
        string,
        { count: number; expires: number }
    >();

    constructor(private readonly now: () => number) {}

    request(platform: Platform, source: string, target: string) {
        if (!/^\d{1,20}$/.test(source) || !/^\d{1,20}$/.test(target))
            return null;
        const now = this.now();
        for (let attempt = 0; attempt < 4; attempt++) {
            const code = generateCode();
            if (this.pending.has(code)) continue;
            this.makeRoom(platform, source, target, now);
            this.pending.set(code, {
                platform,
                source,
                target,
                expires: now + lifetime,
            });
            return code;
        }
        return null;
    }

    private makeRoom(
        platform: Platform,
        source: string,
        target: string,
        now: number
    ) {
        // Map iteration keeps insertion order even when requests share a timestamp.
        let oldestForTarget: string | undefined;
        let count = 0;
        for (const [code, entry] of this.pending) {
            if (
                entry.expires <= now ||
                (entry.platform === platform && entry.source === source)
            ) {
                this.pending.delete(code);
            } else if (entry.platform === platform && entry.target === target) {
                oldestForTarget ??= code;
                count++;
            }
        }
        if (count >= 3 && oldestForTarget) this.pending.delete(oldestForTarget);
        if (this.pending.size >= 64) {
            const oldest = this.pending.keys().next();
            if (!oldest.done) this.pending.delete(oldest.value);
        }
    }

    take(platform: Platform, target: string, code: string) {
        const now = this.now();
        const key = platform + ':' + target;
        const failures = this.failures.get(key);
        if (failures && failures.expires > now && failures.count >= 5)
            return null;
        const request = this.pending.get(code);
        if (
            !request ||
            request.expires <= now ||
            request.platform === platform ||
            request.target !== target
        ) {
            if (failures && failures.expires > now) failures.count++;
            else this.startWindow(key, now);
            return null;
        }
        // Consume synchronously before the first database read.
        this.pending.delete(code);
        return request.source;
    }

    private startWindow(key: string, now: number) {
        const window = { count: 1, expires: now + lifetime };
        this.failures.set(key, window);
        setTimeout(() => {
            if (this.failures.get(key) === window) this.failures.delete(key);
        }, lifetime).unref();
    }
}

import type { RequestHandler } from 'express';
import { LRUCache } from 'lru-cache';

type Window = { end: number; count: number };
type Buckets = { oauth?: Window; general?: Window };

export function createLimiter() {
    const clients = new LRUCache<string, Buckets>({ max: 10_000 });
    return (address: string, now: number, kind: keyof Buckets) => {
        const buckets = clients.get(address) ?? {};
        const window = buckets[kind];
        if (!window || now >= window.end) {
            buckets[kind] = { end: now + 60_000, count: 1 };
            clients.set(address, buckets);
            return 0;
        }
        if (window.count >= (kind === 'oauth' ? 20 : 240))
            return Math.ceil((window.end - now) / 1000);
        window.count++;
        return 0;
    };
}

export function rateLimit(now: () => number): RequestHandler {
    const limit = createLimiter();
    return (req, res, next) => {
        const oauth = /^\/auth\/[^/]+\/(login|callback)\/?$/i.test(req.path);
        const address = req.ip ?? 'unknown';
        const retry = limit(address, now(), oauth ? 'oauth' : 'general');
        if (!retry) {
            next();
            return;
        }
        res.set('Retry-After', String(retry));
        res.status(429).json({ error: 'Too many requests' });
    };
}

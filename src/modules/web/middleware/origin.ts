import type { RequestHandler } from 'express';
import logger from '../../../core/logger/logger';

function matchesOrigin(value: string | undefined, expected: URL) {
    return URL.parse(value ?? '')?.href === expected.origin + '/';
}

export function requireOrigin(expected: URL): RequestHandler {
    return (req, res, next) => {
        if (
            ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
            matchesOrigin(req.headers.origin, expected)
        ) {
            next();
            return;
        }
        logger.warn('Invalid dashboard request origin');
        res.status(403).json({ error: 'Invalid request origin' });
    };
}

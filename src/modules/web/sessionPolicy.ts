import type { RequestHandler } from 'express';
import type { Cookie, CookieOptions } from 'express-session';

const lifetime = 8 * 60 * 60 * 1000;

export function sessionCookie(publicUrl: URL): CookieOptions {
    return {
        httpOnly: true,
        secure: publicUrl.protocol === 'http:' ? 'auto' : true,
        sameSite: 'lax',
        maxAge: lifetime,
    };
}

// The session store restores cookie settings from the previous login.
function updateCookie(cookie: Cookie, secure: CookieOptions['secure']) {
    cookie.originalMaxAge = lifetime;
    if (secure === true) cookie.secure = true;
}

export function expireIdentities(
    now: () => number,
    publicUrl: URL
): RequestHandler {
    const { secure } = sessionCookie(publicUrl);
    return (req, _res, next) => {
        updateCookie(req.session.cookie, secure);

        const cutoff = now() - lifetime;
        for (const platform of ['discord', 'fluxer'] as const) {
            const identity = req.session[platform];
            if (!identity) continue;
            const at = identity.loggedInAt;
            if (typeof at !== 'number' || !Number.isFinite(at) || at <= cutoff)
                delete req.session[platform];
        }
        next();
    };
}

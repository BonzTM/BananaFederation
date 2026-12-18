import type { StoredIdentity } from '../session';

export async function providerJson(
    url: string,
    init: RequestInit
): Promise<unknown> {
    const response = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`OAuth provider returned HTTP ${response.status}`);
    }
    return response.json();
}

export function tokenFrom(data: unknown): string {
    if (
        !data ||
        typeof data !== 'object' ||
        !('access_token' in data) ||
        typeof data.access_token !== 'string' ||
        !/^\S{1,8192}$/.test(data.access_token)
    )
        throw new Error('Invalid OAuth token response');
    return data.access_token;
}

function account(
    value: unknown,
    name: 'username' | 'name',
    image: 'icon' | 'avatar'
) {
    const row = value as Record<string, unknown> | null;
    const id = row?.id;
    const label = row?.[name];
    const hash = row?.[image];
    if (
        typeof id !== 'string' ||
        !/^\d{1,20}$/.test(id) ||
        typeof label !== 'string' ||
        !label ||
        label.length > 256
    )
        throw new Error('Invalid OAuth profile');
    if (
        hash != null &&
        (typeof hash !== 'string' || !/^[-\w]{1,256}$/.test(hash))
    )
        throw new Error('Invalid OAuth image');
    return { id, label, hash };
}

export function identityFrom(
    user: unknown,
    guilds: unknown,
    cdn: string,
    extension: 'png' | 'webp'
): StoredIdentity {
    const profile = account(user, 'username', 'avatar');
    if (!Array.isArray(guilds) || guilds.length > 1000)
        throw new Error('Invalid OAuth guild list');
    return {
        id: profile.id,
        username: profile.label,
        avatarUrl: profile.hash
            ? `${cdn}/avatars/${profile.id}/${profile.hash}.${extension}`
            : null,
        guilds: guilds.map((item: unknown) => {
            const { id, label, hash } = account(item, 'name', 'icon');
            const permissions = (item as Record<string, unknown>).permissions;
            if (
                typeof permissions !== 'string' ||
                !/^\d{1,20}$/.test(permissions) ||
                BigInt(permissions) > BigInt('18446744073709551615')
            )
                throw new Error('Invalid OAuth permission bitfield');
            return {
                id,
                name: label,
                icon: hash ? `${cdn}/icons/${id}/${hash}.${extension}` : null,
                permissions,
            };
        }),
    };
}

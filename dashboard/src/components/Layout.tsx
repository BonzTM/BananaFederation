import { useEffect, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { LogOut, ShieldUser } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { useLogout, useMe } from '@/api/client';
import type { Identity, MeResponse } from '../../../src/modules/web/types';
import { PlatformLoginButton } from './PlatformLoginButton';
import LoginPrompt from './LoginPrompt';

function IdentityChip({
    platform,
    identity,
}: {
    platform: 'discord' | 'fluxer';
    identity: Identity | null | undefined;
}) {
    if (!identity) {
        return (
            <PlatformLoginButton
                platform={platform}
                href={`/api/auth/${platform}/login`}
                size="sm"
            />
        );
    }
    return (
        <div className="flex min-w-0 items-center gap-2 rounded-lg border px-2 py-1">
            <span className="sr-only">
                {platform === 'discord' ? 'Discord' : 'Fluxer'} account
            </span>
            <Avatar className="size-6">
                {identity.avatarUrl && (
                    <AvatarImage src={identity.avatarUrl} alt="" />
                )}
                <AvatarFallback>
                    {identity.username.slice(0, 2).toUpperCase()}
                </AvatarFallback>
            </Avatar>
            <span
                className="max-w-[11vw] truncate text-sm sm:max-w-36"
                title={identity.username}
            >
                {identity.username}
            </span>
        </div>
    );
}

function Brand() {
    return (
        <Link
            to="/"
            aria-label="BananaFederation home"
            className="flex items-center gap-2 font-semibold tracking-tight"
        >
            <img src="/logo.svg" alt="" width="44" height="28" />
            BananaFederation
        </Link>
    );
}

function Accounts({ me }: { me: MeResponse }) {
    const logout = useLogout();
    return (
        <div className="flex w-full items-center justify-between gap-1 sm:w-auto sm:gap-2">
            {me.isOwner && (
                <Button
                    aria-label="Admin dashboard"
                    variant="ghost"
                    size="icon-sm"
                    render={<Link to="/admin" />}
                >
                    <ShieldUser aria-hidden="true" />
                </Button>
            )}
            <IdentityChip platform="discord" identity={me.discord} />
            <IdentityChip platform="fluxer" identity={me.fluxer} />
            {(me.discord || me.fluxer) && (
                <Button
                    aria-label="Log out"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => logout.mutate()}
                >
                    <LogOut aria-hidden="true" />
                </Button>
            )}
        </div>
    );
}

export function Layout({
    children,
    title,
    requiredAuth = 'either',
}: {
    children: ReactNode;
    title?: string;
    requiredAuth?: 'none' | 'either' | 'both';
}) {
    const { data: me, isPending, isError, refetch } = useMe();

    useEffect(() => {
        if (title) {
            document.title = `${title} | BananaFederation Dashboard`;
        } else {
            document.title = 'BananaFederation Dashboard';
        }
    }, [title]);

    const missingAuth =
        (requiredAuth === 'either' && !me?.discord && !me?.fluxer) ||
        (requiredAuth === 'both' && (!me?.discord || !me?.fluxer));

    if (isPending)
        return (
            <main className="p-8" role="status">
                Loading dashboard…
            </main>
        );
    if (isError)
        return (
            <main className="grid min-h-svh place-content-center gap-4 p-6">
                <Brand />
                <p role="alert">Could not load your session.</p>
                <Button onClick={() => void refetch()}>Try again</Button>
            </main>
        );
    if (missingAuth && !me.discord && !me.fluxer)
        return (
            <main>
                <LoginPrompt />
            </main>
        );

    return (
        <div className="mx-auto flex min-h-svh max-w-5xl flex-col gap-6 px-4 py-6">
            <header className="flex flex-wrap items-center justify-between gap-4">
                <Brand />
                <Accounts me={me} />
            </header>
            <main className="min-w-0 flex-1">
                {missingAuth ? (
                    <p>Connect both accounts to continue.</p>
                ) : (
                    children
                )}
            </main>
        </div>
    );
}

import { PlatformLoginButton } from './PlatformLoginButton';

function LoginPrompt() {
    return (
        <section className="grid min-h-svh place-items-center px-5 py-12">
            <div className="w-full max-w-sm text-center">
                <img
                    src="/logo.svg"
                    alt=""
                    width="136"
                    height="84"
                    className="mx-auto mb-6"
                />
                <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
                    BananaFederation
                </h1>
                <p className="mx-auto mt-3 max-w-xs text-sm leading-relaxed text-muted-foreground">
                    Sign in with either account to manage your Discord and
                    Fluxer servers.
                </p>
                <div className="mx-auto mt-8 grid max-w-xs gap-3">
                    <PlatformLoginButton
                        platform="discord"
                        href="/api/auth/discord/login"
                        className="h-11"
                    >
                        Continue with Discord
                    </PlatformLoginButton>
                    <PlatformLoginButton
                        platform="fluxer"
                        href="/api/auth/fluxer/login"
                        className="h-11"
                    >
                        Continue with Fluxer
                    </PlatformLoginButton>
                </div>
            </div>
        </section>
    );
}

export default LoginPrompt;

# Dashboard

Server administrators can manage links in a browser. Ask the bridge operator to configure access first.

## What it does

A webhook lets the bridge post messages in a channel. You can view servers, invite bots, pair channels individually or by name, and remove links. Dashboard login is separate from [member linking](members.md).

## Before you start

Register the following OAuth callbacks with the bot applications. Replace the placeholder with the external dashboard origin. Login requests `identify guilds` to read your account and server permissions.

| Application | Redirect URI |
|---|---|
| Discord | `<BF_WEB_PUBLIC_URL>/api/auth/discord/callback` |
| Fluxer | `<BF_WEB_PUBLIC_URL>/api/auth/fluxer/callback` |

## Settings

**Warning.** Protect the client secrets and session key. Never share the environment file.

1. Set `BF_WEB_PUBLIC_URL` to the external HTTPS origin.
2. Set `BF_DISCORD_APP_ID` and `BF_FLUXER_APP_ID`.
3. Set `BF_DISCORD_CLIENT_SECRET` and `BF_FLUXER_CLIENT_SECRET`.
4. Set `BF_FLUXER_BASE_URL` for self-hosted login. Otherwise login uses `https://web.fluxer.app`.
5. Set `BF_SESSION_SECRET` to a private random value. Without it startup fails.
6. Set `BF_ENABLE_WEB_DASHBOARD=true`.

## Expose it safely

**Warning.** The UI and invite URL endpoint are public to anyone with network access. OAuth checks callback state. Link changes have no separate anti-forgery token. Restrict access to trusted networks.

1. Save this as `dashboard.yml` beside your Compose file. Compose publishes nothing by default. Adjust both ports if you change `BF_WEB_PORT`.

```yaml
services:
  bananafederation:
    ports:
      - "127.0.0.1:9092:9092"
```

2. In the [installation shell](installation.md#choose-one-postgresql-setup) on Linux, run `export COMPOSE_FILE="${COMPOSE_FILE:?}:dashboard.yml"`. Include this override on later deployments too.
3. Forward the external origin through an HTTPS proxy to that local port.
4. Configure the proxy to overwrite forwarded headers.
5. Match `BF_WEB_TRUST_PROXY` to the trusted path (one hop by default).
6. Recreate the service with `docker compose up -d bananafederation`.

The 30-day session cookie uses HttpOnly and SameSite Lax. Secure depends on detected HTTPS. The image serves the UI in production. For source development run `pnpm --dir dashboard dev` alongside the API.

## Log in

1. Open the address in `BF_WEB_PUBLIC_URL`.
2. Authorize Discord.
3. Authorize Fluxer.

Permissions come from the login session. Sign out and back in after role changes.

## Link servers and channels

**Warning.** Links relay immediately. Removing a server bridge removes every pair.

1. Select the two servers to link.
2. Create the bridge.
3. Open the bridge to choose channels.
4. Review both audiences before confirming any pair.

## Who can do what

| To do this | You need |
|---|---|
| See a bridge | Manage Server on either server |
| Create a bridge | Sign in to both platforms, and Manage Server on both servers |
| Remove a bridge | Manage Server on either server |
| List, preview, add or remove channel pairs | Manage Webhooks on either server |

If a channel pair fails to link, the bridge tries to remove the webhooks it created. If it cannot remove one, the log shows the webhook ID. Verify the ID before removing a leftover webhook on that platform. Automatic linking continues with other pairs.

## Admin page

Open `/admin` for statistics. The API checks that a signed-in account matches `BF_DISCORD_OWNER_ID` or `BF_FLUXER_OWNER_ID`.

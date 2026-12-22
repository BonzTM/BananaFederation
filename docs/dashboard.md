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

1. Set `BF_WEB_PUBLIC_URL` to the browser's exact HTTPS origin. Match the scheme, host and port.
2. Set `BF_DISCORD_APP_ID` and `BF_FLUXER_APP_ID`.
3. Set `BF_DISCORD_CLIENT_SECRET` and `BF_FLUXER_CLIENT_SECRET`.
4. Set `BF_FLUXER_BASE_URL` for self-hosted login. Otherwise login uses `https://web.fluxer.app`.
5. Set `BF_SESSION_SECRET` to a private random value. Without it startup fails.
6. Set `BF_ENABLE_WEB_DASHBOARD=true`.

## Expose it safely

**Warning.** The UI and invite URL endpoint are public to anyone with network access. Restrict access to trusted networks.

OAuth checks callback state. The API requires a matching `Origin` header for all methods except GET, HEAD and OPTIONS. This includes link changes and logout.

The rate limit counts requests per client address. Each address can make 20 login and callback requests combined and 240 other API requests per minute. If the API returns 429, wait the number of seconds in `Retry-After`.

**Warning.** If `BF_WEB_TRUST_PROXY` trusts a proxy that is not there, a client can choose its own address, so run the dashboard only behind the proxy you configured.

**Warning.** For an HTTPS public URL, the dashboard requires a Secure cookie. If Express does not trust the proxy that reports HTTPS, login fails instead of sending the cookie over HTTP.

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

The eight-hour session cookie uses HttpOnly and SameSite Lax. An HTTP public URL uses automatic HTTPS detection. The production image serves the UI.

## Development UI

Set `BF_WEB_PUBLIC_URL` to the Vite origin, for example `http://localhost:5173`. Register both callbacks with that origin. Run `pnpm --dir dashboard dev` alongside the API. Open the Vite address. Vite forwards `/api` to the backend.

## Log in

1. Open the address in `BF_WEB_PUBLIC_URL`.
2. Authorize Discord.
3. Authorize Fluxer.

Each platform login expires after eight hours, even if you stay active. The dashboard keeps the permissions from that login until it expires. Sign out and back in after role changes. Sessions from older builds require a new login.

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

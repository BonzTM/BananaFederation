# Configuration

Bridge operators can copy [.env.example](../.env.example) to `.env` and change the settings below. A dash means unset. Only the bot tokens are always required by the bridge. Other requirements depend on the feature.

**Warning.** Keep tokens, passwords and health URLs private. Run `chmod 600 .env`. Never give the running bridge the Fluxer database owner’s credentials.

Recreate the container with `docker compose up -d bananafederation` after editing the file. The bridge lists invalid settings at startup and stops, even if the feature is off.

| Type | How to enter it |
|---|---|
| Switch | Use `true` or `false`. The bridge also accepts yes, no, 1 and 0. Case does not matter. Do not add spaces. |
| Number | Use whole numbers from 1 to 65535 for ports. Counts start at zero and positive whole numbers start at one, with a maximum of 9007199254740991 for both. Blank numbers and switches use their defaults. |
| ID | Use 15–25 digits. Separate multiple IDs with spaces or commas. |
| URL | Include `http://` or `https://`. |
| Proxy | Enter the number of trusted hops, lowercase true or false, an IP address, a network range or a name such as `loopback`. |

## Bots and commands

| Setting | Default | Allowed | Purpose and requirements |
|---|---|---|---|
| `BF_IMAGE` | `bananafederation:local` | image | Choose the local image Compose should run. Pull it before starting. |
| `BF_CONFIG_PATH` | `./config/bananafederation` | path | The bridge keeps configuration and logs here. Compose sets this to `/config`. |
| `NODE_ENV` | `–` | text | Set this to `production` to serve the built dashboard. The image already does this. |
| `BF_FLUXER_TOKEN` | `–` | secret | Supply the Fluxer bot token directly or by file. |
| `BF_FLUXER_TOKEN_FILE` | – | path | Read `BF_FLUXER_TOKEN` from this file instead. |
| `BF_FLUXER_APP_ID` | `–` | ID | Use the Fluxer application ID for invite links and dashboard login. |
| `BF_DISCORD_TOKEN` | `–` | secret | Supply the Discord bot token directly or by file. |
| `BF_DISCORD_TOKEN_FILE` | – | path | Read `BF_DISCORD_TOKEN` from this file instead. |
| `BF_DISCORD_APP_ID` | `–` | ID | Use the Discord application ID for invite links and dashboard login. |
| `BF_COMMAND_PREFIX` | `!b ` | text | Start server commands with this text. Include the trailing space. |
| `BF_FLUXER_OWNER_ID` | `–` | ID | This account can request private reports and see dashboard statistics. |
| `BF_DISCORD_OWNER_ID` | `–` | ID | This account gets private reports and dashboard statistics. It can run `!b sync mode apply` in **any linked Discord server**. Only the designated reset account can reset threads. |
| `BF_DELETE_INVOCATION` | `false` | switch | Remove the original command after the bot answers. The reply can still identify the command. |
| `BF_RELAY_TYPING` | `false` | switch | Show the bot typing when someone types on the other platform. |

## Monitoring and Fluxer

A health URL is an address your uptime monitor gives you to receive status updates. Leave it blank to skip those updates. In defaults below, `base` means `BF_FLUXER_BASE_URL`. If it is empty, the bridge leaves those addresses unset.

| Setting | Default | Allowed | Purpose and requirements |
|---|---|---|---|
| `BF_DISCORD_HEALTH_URL` | `–` | URL | Send Discord status to this health URL. |
| `BF_DISCORD_HEALTH_TOKEN` | `–` | secret | The bridge adds this token to the end of the Discord health URL. |
| `BF_DISCORD_HEALTH_TOKEN_FILE` | – | path | Read `BF_DISCORD_HEALTH_TOKEN` from this file instead. |
| `BF_FLUXER_HEALTH_URL` | `–` | URL | Send Fluxer status to this health URL. With it set, failed API checks can trigger a reconnect. |
| `BF_FLUXER_HEALTH_TOKEN` | `–` | secret | The bridge adds this token to the end of the Fluxer health URL. |
| `BF_FLUXER_HEALTH_TOKEN_FILE` | – | path | Read `BF_FLUXER_HEALTH_TOKEN` from this file instead. |
| `BF_METRICS_PORT` | `9091` | port | Serve health checks and metrics on this port. Keep it private because anyone who can reach it can read them. |
| `BF_FLUXER_AUTODISCOVERY_DOMAIN` | `–` | URL | Find the Fluxer services from an address like `https://chat.example.com`. Omit credentials, query and fragment. |
| `BF_FLUXER_BASE_URL` | `–` | URL | For self-hosted Fluxer, enter the address you open in a browser. Links and login need it even with discovery. |
| `BF_FLUXER_API_URL` | `base/api` | URL | Use this address for Fluxer API calls. |
| `BF_FLUXER_MEDIA_URL` | `base/media` | URL | Fetch media from this address. |
| `BF_FLUXER_STATIC_CDN_URL` | `base/static` | URL | Fetch static files from this address. |
| `BF_FLUXER_INVITE_URL` | `base/invite` | URL | Use this address for Fluxer invites. |
| `BF_FLUXER_GUILD_CACHE_LIMIT` | `0` | count | Pass this server cache limit to the Fluxer client. |
| `BF_FLUXER_CHANNEL_CACHE_LIMIT` | `0` | count | Pass this channel cache limit to the Fluxer client. |

## PostgreSQL and relay

| Setting | Default | Allowed | Purpose and requirements |
|---|---|---|---|
| `BF_DB_DIALECT` | `postgres` | postgres | The bridge only supports PostgreSQL. |
| `BF_DB_NAME` | `bananafederation` | text | Choose the database that stores links and messages awaiting delivery. |
| `BF_DB_USER` | `bananafederation_user` | text | Connect to the bridge database as this user. |
| `BF_DB_PASS` | `–` | secret | Use this password for password authentication. Leave it blank with bundled PostgreSQL. |
| `BF_DB_PASS_FILE` | – | path | Read `BF_DB_PASS` from this file instead. |
| `BF_DB_HOST` | `localhost` | text | Choose a host the bridge can reach. The template uses `postgres` for Compose. |
| `BF_DB_PORT` | `5432` | port | Connect to PostgreSQL on this port. |
| `BF_DISABLE_MESSAGE_QUEUE` | `false` | switch | Review [pending messages](operations.md#queue-inspection) first. Turning this on stops retries and stops recording ordinary channel sends before delivery. |
| `BF_QUEUE_TTL_MS` | `300000` | positive | Keep undelivered message content for up to this many milliseconds. |
| `BF_RELAY_CATCH_UP` | `true` | switch | Look for missed messages after downtime. |
| `BF_RELAY_CATCH_UP_MAX_AGE_HOURS` | `24` | 1–168 | Ignore messages older than this many hours when catching up. |
| `BF_RELAY_CATCH_UP_MAX_MESSAGES` | `100` | 1–100 | Read up to this many messages per channel in each direction before filtering them. |

## Dashboard and build

The published image sets both build values. A link in statistics requires a valid revision and repository URL.

| Setting | Default | Allowed | Purpose and requirements |
|---|---|---|---|
| `BF_ENABLE_WEB_DASHBOARD` | `false` | switch | Turn on the [dashboard](dashboard.md) and its API. |
| `BF_WEB_PORT` | `9092` | port | Listen on this port for dashboard requests. |
| `BF_WEB_PUBLIC_URL` | `http://localhost:<port>` | URL | Match the browser's exact origin (scheme, host and port) for OAuth redirects and API changes. |
| `BF_SESSION_SECRET` | `–` | secret | Supply a random secret to sign login cookies. The dashboard cannot start without it. |
| `BF_WEB_TRUST_PROXY` | `1` | proxy | Specify which proxies can report HTTPS and the client IP for rate limits. Trust only proxies you control. |
| `BF_DISCORD_CLIENT_SECRET` | `–` | secret | Supply the Discord application secret for dashboard login. |
| `BF_FLUXER_CLIENT_SECRET` | `–` | secret | Supply the Fluxer application secret for dashboard login. |
| `GIT_COMMIT` | `–` | 7–40-hex | Show this revision in statistics when running from source. Use 7–40 hexadecimal digits. |
| `REPO_URL` | `–` | HTTPS | Link the revision to this public repository. Omit credentials and include at least two path segments. Use at most 512 characters. |

## Optional features

A webhook lets the bridge post in a channel. In dry-run mode the bridge previews changes to server settings. In apply mode it makes them. Read-only mode prevents those changes even if a server approved them.

**Warning.** Messages and local archive updates can continue during previews. Check [what can change](operations.md#write-boundaries). If database setup for add-ons fails, ordinary chat can continue without them.

| Setting | Default | Allowed | Purpose and requirements |
|---|---|---|---|
| `BF_ADDONS_ENABLED` | `false` | switch | Allow the individual features below to start. |
| `BF_ADDON_GUILD_SYNC` | `false` | switch | Copy server settings from Discord to Fluxer. This also connects threads, pins and reactions. |
| `BF_ADDON_HISTORY` | `false` | switch | Bring older Discord conversations into channels and threads managed by server sync. |
| `BF_HISTORY_INLINE_MAX` | `0` | 0–10000000 | Above this message count, put older messages in a locked thread. Zero keeps them in the channel. |
| `BF_HISTORY_SEND_INTERVAL_MS` | `1050` | 0–60000 | Wait this many milliseconds between messages sent through the same webhook. Reduce this only if Fluxer’s rate limit is disabled. |
| `BF_ADDON_IDENTITY` | `false` | switch | Let members link their accounts. Enable Server Members on Discord first or the bot cannot sign in. |
| `BF_ADDON_ARCHIVE` | `false` | switch | Save Discord messages and files locally, even when server changes are paused. |
| `BF_ARCHIVE_DIR` | `–` | path | Give the archive a private, writable absolute path without symbolic links. Only one process may write there. |
| `BF_ARCHIVE_MIN_FREE_GB` | `20` | 0–100000 | Pause downloads when free space falls below this many GB. |
| `BF_ARCHIVE_RECONCILE_CHANNELS` | `–` | IDs | Recheck up to 50 Discord channels or threads. This can delete local data in every mode. |
| `BF_ADDON_NAME_SYNC` | `false` | switch | Update Discord display names on messages in Fluxer. Server sync must be allowed to make changes. Live messages and threads need the archive. |
| `BF_ADDON_MESSAGE_OWNERSHIP` | `false` | switch | Give linked members control of their messages on Fluxer. Enable account linking and name sync first. Read [ownership risks](operations.md#message-ownership). |
| `BF_ADDON_AFK_MOVER` | `false` | switch | Move idle members of one linked Fluxer community to an AFK voice channel. Read [AFK mover](operations.md#afk-mover) first. |
| `BF_AFK_CHANNEL_ID` | `–` | ID | Supply the Fluxer voice channel that receives idle members. The AFK mover needs it. |
| `BF_AFK_TIMEOUT_MINUTES` | `15` | 1–1440 | Move a member after this many idle minutes. |
| `BF_AFK_EXCLUDE_CHANNELS` | `–` | IDs | Never move anyone out of these Fluxer voice channels. Categories do not count. |
| `BF_AFK_DRY_RUN` | `true` | switch | Log each AFK move without making it. Moves also need apply mode on the server. |
| `BF_FLUXER_DB_HOST` | `–` | text | Supply the Fluxer database host for name sync. |
| `BF_FLUXER_DB_PORT` | `5432` | port | Connect to Fluxer’s PostgreSQL server on this port. |
| `BF_FLUXER_DB_NAME` | `fluxer` | text | Select the database used by Fluxer. |
| `BF_FLUXER_DB_USER` | `bananafederation_bridge` | text | Use a dedicated restricted login. Never run the bridge as database owner. |
| `BF_FLUXER_DB_PASS` | `–` | secret | Supply the restricted login’s password for name sync, directly or by file. |
| `BF_FLUXER_DB_PASS_FILE` | – | path | Read `BF_FLUXER_DB_PASS` from this file instead. |
| `BF_ADDONS_MODE` | `dry-run` | dry-run/read-only | Choose whether to preview changes or keep server sync read-only. Only Discord commands can select apply mode. |
| `BF_ADDONS_ALLOW_APPLY` | `false` | switch | Let individual servers approve changes. This switch does not stop live chat or local archiving. |
| `BF_ADDONS_EXCLUDE_CHANNELS` | `–` | IDs | Skip these Discord channels or categories for add-ons. Existing messages on Fluxer remain. |
| `BF_ADDONS_RESET_USER_ID` | `–` | ID | Only this Discord user may delete synced Fluxer threads to rebuild them. Leave blank to disable the command. |

## Compose secrets

| Setting | Default | Allowed | Purpose and requirements |
|---|---|---|---|
| `BF_ADMIN_PASSWORD_PATH` | – | Host file path | Point Compose to the administrator password file for bundled PostgreSQL setup. Keep it outside the bridge container. |
| `BF_BRIDGE_PASSWORD_PATH` | – | Host file path | Point Compose to the bridge login password file when using bundled PostgreSQL. |

<a id="file-settings-and-modes"></a>
## Secret files

Mount secret files read-only. A file overrides the direct value. The bridge removes surrounding whitespace and stops if it cannot read a file.

### Offline repair

The [repair tool](operations.md#offline-history-repair) also accepts `_FILE` for `BF_FLUXER_APP_ID` and both databases’ host, port, name, user and password settings. Use the Fluxer bot user ID here. Supply both connections explicitly. Omit unused ports instead of setting them empty.

## Typing

Typing skips bots, threads and direct messages. Channel exclusions do not stop typing or live chat. The bot requests Discord’s Guild Message Typing events. It sends at most once per destination every eight seconds without retries.

## How features interact

- Account linking copies eligible roles and nicknames. The bridge removes at most 25 roles per server link in any hour.
- The bot reacts once per emoji. Custom emoji need a matching emoji on the other server. Discord wins if both sides change the same [thread setting](design/two-way-thread-settings.md) before the bridge checks.
- The [operations guide](operations.md#metrics) describes the metrics for [channel catch-up](design/relay-catch-up.md).
- Text and announcement channels can open immediately when older messages go into a separate thread. Voice channel history stays in the channel.
- Name sync and ownership require server sync from Discord to Fluxer in apply mode. Without the archive, they cover only messages brought over by history import.
- Check [commands](commands.md) for access, [dashboard](dashboard.md) for login and [privacy](privacy.md) before collecting content.

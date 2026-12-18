# Fresh installation

PostgreSQL is required. The [all-in-one setup](../docker-compose-aio.yml) starts PostgreSQL 16 for you. Use Docker with Compose, a Discord server and a Fluxer community you administer. Use fresh storage for this procedure. For an existing bridge, follow the [cutover runbook](migrating-from-bifrost.md).

## From SQLite

**Warning.** BananaFederation no longer reads SQLite. There is no supported automatic conversion. The SQLite file holds server and channel links, message links and queued deliveries. Starting fresh loses those message links. Edits and deletes of old messages will no longer mirror.

Let the old bridge drain its queue. Stop it and back up the file. For a fresh start, [install with PostgreSQL and re-link servers and channels](#configure-the-bots). Any remaining queued work stays in the old file.

## Settings

The bridge reads [settings](../src/core/config/config.ts) once at startup. Invalid values stop startup. The bridge lists all problems together, including invalid switches and limits for disabled features. Use `true`, `1`, `yes`, `false`, `0` or `no` for switches. Case does not matter. Remove surrounding spaces. Restart after changing settings.

Leave `BF_FLUXER_HEALTH_URL` empty unless you want to send status updates to an uptime monitor. The bridge reconnects automatically after repeated gateway failures. Setting the URL makes repeated Fluxer REST failures trigger a reconnect too.

Run bridge commands from a human account in a server channel. When account linking is enabled, DM the bot `link` without the command prefix.

### Typing indicators

Set `BF_RELAY_TYPING=true` and restart to relay typing in both directions. The default is `false`.
This adds Discord’s non-privileged [GuildMessageTyping intent](https://docs.discord.com/developers/events/gateway#gateway-intents).
People in the linked channel see the bridge bot typing. Neither platform lets the bot display the remote person’s name.
The bridge sends no message. It skips DMs, threads and bots. Like live messages, typing ignores `BF_ADDONS_EXCLUDE_CHANNELS`.

[Discord](https://docs.discord.com/developers/resources/channel#trigger-typing-indicator) and the [Fluxer client](https://github.com/fluxerapp/fluxer/blob/1081e1b19e9b56e14e7a371214f1311556dea8b8/fluxer_app/src/features/typing/rolling/TypingSendThrottle.ts) expire indicators after 10 seconds.
The bridge allows one send per destination channel every 8 seconds, matching Fluxer’s refresh interval. It drops failed indicators without queueing or retrying them.

## Configure the bots

**Warning.** Tokens allow live writes. Never share applications with another running bridge. Keep credentials outside version control.

1. Create a bot application in the Discord developer portal.
2. Enable Message Content for the Discord bot.
3. Enable Server Members before turning on identity sync.
4. Create a bot application on the intended Fluxer instance.
5. [Pull a published image](#container-images) or build the local image from the repository root with `docker build -t bananafederation:local .`.
6. Create a private environment file with `install -m 600 .env.example .env`.
7. Set `BF_DISCORD_TOKEN` and `BF_FLUXER_TOKEN` to the respective bot tokens.
8. Set `BF_DISCORD_APP_ID` and `BF_FLUXER_APP_ID` to the application IDs for the invite links.
9. For self-hosted Fluxer, set `BF_FLUXER_BASE_URL` to the browser origin, such as `https://chat.example.org`.

The [Discord client](../src/wiring/discordEvents.ts) requests Guilds, Guild Messages and Message Content. [Add-ons](../src/core/modules/intents.ts) request additional intents. The [Fluxer client](../src/wiring/fluxerEvents.ts) sets intents to zero. The [example](../.env.example) lists URL overrides and optional owner IDs. The two token settings also accept a `_FILE` suffix with a readable, read-only container path.

## Container images

The [publishing workflow](../.github/workflows/image.yml) targets Linux amd64 and pushes to `ghcr.io/bonztm/bananafederation`.

- Pushes to `main` publish `edge` and `sha-<first seven commit hex digits>`.
- Published releases use the release tag without its leading `v` (for example, `v1.2.3` becomes `1.2.3`). Only stable releases also update `latest`.
  The names `edge`, `latest` and the prefix `sha-` are reserved.
- Manual runs publish only `sha-<first seven commit hex digits>`.

`edge` is an unreleased build of `main`. Publishing runs independently of the [verification workflow](../.github/workflows/code-quality.yml).
Before deploying it, confirm that verification passed for the same commit.

The image is public and needs no sign-in. If you publish from a private fork, its package is private:
use a personal access token with `read:packages`, kept in a private file at `$HOME/.config/ghcr-token` outside the checkout. Never put the token on the command line.

Pin both the tag and digest for deployments. The [bridge service](../docker-compose.yml) sets `pull_policy: never`.

1. Copy the full `ghcr.io/bonztm/bananafederation:<tag>@sha256:<digest>` reference from the workflow job summary.
2. Export it as `BF_IMAGE` in the shell that runs Compose.
3. For a private package only, sign in with `docker login ghcr.io --username "YOUR_GITHUB_USERNAME" --password-stdin < "$HOME/.config/ghcr-token"`.
4. Run `docker pull "$BF_IMAGE"` before starting Compose.

## Choose one PostgreSQL setup

**Warning.** Keep database owner credentials out of the bridge configuration. All [offline history](operations.md#write-boundaries) modes that use `--apply` require Fluxer owner credentials. Supply them only to the offline process. Preview with `--threads`. Review skipped threads even if other moves succeed.

Both Compose options use PostgreSQL and a local image. Set `BF_IMAGE` to override the local tag. The [database settings](../src/core/config/config.ts) default to `BF_DB_DIALECT=postgres`.

### New database with Compose

**Warning.** The [bootstrap](../deploy/init-postgres.sql) runs only on an empty database volume. Changing a password file later does not rotate the login.

1. Generate two different random single-line passwords in separate private files outside the checkout.
2. Export `BF_ADMIN_PASSWORD_PATH` in the shell with the absolute path to the administrator file.
3. Export `BF_BRIDGE_PASSWORD_PATH` with the absolute path to the bridge file.
4. Allow the PostgreSQL container user to read both files and the initialization SQL.
5. Allow UID 1000 to read only the bridge password file.
6. Leave `BF_DB_PASS` empty in `.env`.
7. Set `export COMPOSE_FILE=docker-compose-aio.yml` in this shell.

[All-in-one Compose](../docker-compose-aio.yml) sets the database host, port, database name, user and password file. The administrator file is mounted only in PostgreSQL.

### Existing PostgreSQL server

1. Create an empty dedicated database.
2. Grant a dedicated login CONNECT on the database and USAGE and CREATE on its public schema.
3. Set `BF_DB_HOST`, `BF_DB_PORT`, `BF_DB_NAME` and `BF_DB_USER` in `.env`.
4. Set `BF_DB_PASS` or mount a secret at `BF_DB_PASS_FILE`.
5. Set `export COMPOSE_FILE=docker-compose.yml`.

Use a host reachable from inside the bridge container. The [bridge-only service](../docker-compose.yml) persists `/config` and publishes no ports.

## Start and link

1. Validate with `docker compose config -q`.
2. Start with `docker compose up -d`.
3. Inspect `docker compose logs bananafederation` for `Database migrations up to date.` and both bot invite links. A fresh database runs base migrations through `00004-message-link-channel-index.js`.
4. Install each bot in its intended server using the logged link.
5. Check View Channel, Send Messages, Embed Links, Attach Files, Read Message History and Manage Webhooks on both test channels.
6. Check [readiness](operations.md#diagnostics).

**Warning.** Linking activates live relay even with add-ons disabled. Use private channels with matching audiences. Each server needs someone with Manage Guild (Manage Server) to approve the bridge. Channel linking requires Manage Webhooks.

7. In Discord, send `!b link <fluxer-guild-id>` with the numeric community ID.
8. Verify the community and give the eight-character code to its administrator.
9. Have that administrator send `!b link accept <code>` in that Fluxer community within 10 minutes. Check the success reply there.
10. In the intended Discord channel, send `!b link <fluxer-channel-id>`.
11. Verify the proposed channel.
12. Send `!b link confirm`.
13. Check the destination with `!b list`.
14. Test sends, edits and deletes in both directions.

Only the accepting server receives the success reply. The requesting server gets no automatic notice. Run `!b list` there to check the new bridge. Before the first channel pair, it reports “No channel links found for this server.”

You can also request from Fluxer and accept in Discord. A restart cancels pending server requests. Request a new code if the old one expires.

Confirm each channel link or unlink within five minutes from the same account on the same server and platform. A new preview for that command replaces your previous preview there.

To remove a bridge, use `!b list` to check the remote ID. Send `!b unlink <id>` on the linked server. A channel ID removes one pair. **A guild ID removes the entire bridge and all its channel links.** Check the preview before sending `!b unlink confirm`.

Link and autolink check both channels before creating webhooks. If a pair fails, the bridge tries to delete its new webhooks. Guild unlink stops if it cannot list channels and removes the database rows in one transaction. Unlink deletes webhooks only after database removal succeeds. Check the logs for cleanup failures and remove any leftover webhooks on the affected platforms.

## Optional add-ons and Fluxer database access

The base relay needs no Fluxer database credentials. Set `BF_ADDONS_ENABLED=true` and the desired feature flags in `.env`. For archive, mount a private writable volume at the absolute `BF_ARCHIVE_DIR` before enabling it. UID 1000 must own or have write access to both storage directories.

**Warning.** Name maintenance can modify Fluxer data. Apply mode can also change community structure. Review the [write boundaries](operations.md#write-boundaries) first. Never supply the Fluxer owner login to the bridge.

The bridge requires `public.fluxer_kv`. Fluxer can use a different table name or schema. If `public.fluxer_kv` is absent, the [installer](../deploy/fluxer-bridge.sql) stops with `relation "public.fluxer_kv" does not exist`. Without an installed check, name sync reports `storage_contract missing`. If the check already exists, it reports `missing relation or columns for public.fluxer_kv`. Name sync blocks writes in both cases. Verify that Fluxer actually uses this relation before enabling maintenance.

1. Create a dedicated unprivileged `bananafederation_bridge` login on self-hosted Fluxer.
2. As Fluxer owner, follow [enhanced Fluxer access](operations.md#enhanced-fluxer-access) for each linked guild. Re-run `deploy/fluxer-bridge.sql` when the bridge reports an older installer version. By default it removes webhook rotation and message ownership for all registered guilds.
3. Set `BF_FLUXER_DB_HOST`, `BF_FLUXER_DB_PORT`, `BF_FLUXER_DB_NAME`, `BF_FLUXER_DB_USER` and `BF_FLUXER_DB_PASS` or `BF_FLUXER_DB_PASS_FILE`.
4. Enable `BF_ADDON_GUILD_SYNC=true` and `BF_ADDON_NAME_SYNC=true` with add-ons enabled.
5. Recreate the bridge with `docker compose up -d bananafederation`.
6. Check the startup logs and confirm `addon_migrations` reaches `00023-history-results`. The migrations create ownership tables even when transfers are disabled. Review the [first history notice after upgrade](operations.md#history-import-results).
7. Review the dry-run plan for the Discord-led link before allowing changes.
8. Set `BF_ADDONS_ALLOW_APPLY=true` only for approved changes.
9. Recreate the bridge to load the setting.
10. As Discord server owner, send `!b sync mode apply` for the approved link.

### Optional webhook rotation

Version 2 remains sufficient for name sync and message transfers. For [offline Fluxer token rotation](operations.md#rotate-a-fluxer-webhook-token), apply base migration `00005-webhook-token-pending.js` through normal startup. This creates the recovery table for linked and history-import webhooks.
Use installer 3 with `-v webhook_rotation=on` only during maintenance.
Retain `-v message_ownership=on` independently if needed. Use the dedicated bridge login for the command.

### Optional message ownership

**Upgrade order matters.** Deploy the new image before running its installer. The previous image pauses message transfers on the extended layout. To roll back, restore the SQL extracted from the previous image before starting that image. Follow the [upgrade and rollback commands](operations.md#upgrade-or-roll-back-post-ownership).

**Warning.** This grants members edit and deletion rights over existing copies.
Read the [rollout and reversal procedure](operations.md#message-ownership) before granting access.
Leave `BF_ADDON_MESSAGE_OWNERSHIP=false` unless you administer Fluxer.
Enable add-ons, identity and name sync. Configure the dedicated Fluxer database login above.
Re-run [the version 3 installer](../deploy/fluxer-bridge.sql) with `-v message_ownership=on` before enabling the switch in dry-run mode.
Use the Discord archive for relay, thread and starter attribution.
History import keeps its own author records.

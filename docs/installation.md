# Fresh installation

This guide takes server owners from a fresh installation to a working bridge. Start with private channels before connecting your community.

## Before you start

PostgreSQL is required. The [all-in-one setup](../docker-compose-aio.yml) starts PostgreSQL 16 for you. Use Docker with Compose, a Discord server and a Fluxer community you administer. Use fresh storage for this procedure. For an existing bridge, follow the [cutover runbook](migrating-from-bifrost.md).

The base relay needs no dashboard, archive or Fluxer database login. Run commands from the root of [your checkout](#get-the-files) in one shell.

<a id="configure-the-bots"></a>
## Create the bots

**Warning.** Anyone with a token can act as the bot. Give each bridge its own bot applications. Keep credentials outside version control.

### Discord bot

1. Create a bot application in the Discord developer portal.
2. Enable Message Content for the Discord bot.

**Warning.** Account linking (identity) needs permission to receive Discord member updates. Without it, Discord refuses the bot’s login and messages stop crossing.

3. Enable Server Members before turning on account linking.

### Fluxer bot

1. Create a dedicated bot on the intended Fluxer instance.
2. Save both application IDs and tokens privately.

### Permissions by feature

**Warning.** Never grant Administrator. Restrict the bots to the intended channels. Manage Messages lets a bot delete messages written by members.

The invite requests **only the base relay row** on both platforms. Add the other permissions by hand for the features you use. Check channel overrides. For role changes and moderation, put the bot’s highest role above the roles it manages and above the highest role of each member it must change.

| Feature | What the bot needs |
|---|---|
| Base relay | View Channel and Read Message History let the bot find messages. Send Messages and Embed Links let it reply with formatted cards. Attach Files allows uploads. Manage Webhooks lets it create the channel connections used to post messages. Manage Messages lets it mirror deletions. |
| Threads and forums | Grant Send Messages in Threads and Manage Threads on both sides for replies, settings and locks. Grant Create Public Threads or Create Private Threads wherever the bot creates that type of thread. |
| Pins and reactions | Grant Pin Messages and Add Reactions on both servers. Keep Read Message History enabled. |
| Server sync | On Fluxer, grant Manage Guild, Manage Channels and Manage Roles to copy settings and permissions. Grant Create Expressions and Manage Expressions to copy emoji and stickers. |
| Account linking | Discord needs Ban Members to check bans. On Fluxer, grant Manage Nicknames, Manage Roles, Ban Members and Moderate Members so the bot can update profiles, roles, bans and timeouts. |
| History import | Give the Discord bot View Channel and Read Message History in every source. Give the Fluxer bot Manage Webhooks on destination channels and Pin Messages to restore pins. To put older conversations in locked history threads, grant Create Public Threads, Send Messages in Threads and Manage Threads on the parent. |
| Archive | Give the Discord bot View Channel and Read Message History wherever it collects messages. The archive needs no Fluxer permissions. |
| AFK mover | On Fluxer, grant Move Members. Grant View Channel in each voice channel the bot must watch. Grant View Channel and Connect in the AFK channel. |

<a id="container-images"></a>
## Get the image

The Linux amd64 image is public and needs no sign-in. You can also [build locally](../CONTRIBUTING.md#build-an-isolated-candidate).

| Tag | Which build it selects |
|---|---|
| `sha-<7 hex digits>` | The first seven digits of the commit identify a main branch or manual build. |
| `edge` | This follows the latest build of the main branch. |
| Release number | Drop the leading `v` from the release tag. Only stable releases update `latest`. |

**Warning.** Check that the [verification workflow](https://github.com/BonzTM/BananaFederation/actions/workflows/code-quality.yml) passed for the same commit. Image publishing runs separately. Never put registry tokens on the command line.

1. Open the matching successful run in [GitHub Actions](https://github.com/BonzTM/BananaFederation/actions/workflows/image.yml).
2. Copy the image reference with its tag and digest from the summary on the run page. The digest pins the exact image even if the tag changes.
3. In the shell you use for Compose, run `export BF_IMAGE='ghcr.io/bonztm/bananafederation:<tag>@sha256:<digest>'` with those values.
4. Only for a private fork, use a token with `read:packages` in a private file outside the checkout. Run `docker login ghcr.io --username "<username>" --password-stdin < "$HOME/.config/ghcr-token"`.
5. Run `docker pull "$BF_IMAGE"`. Compose does not pull the image for you.

## Get the files

The Compose files, `.env.example` and the database bootstrap come from the repository. Use the commit of your image.

1. Clone the repository.
   ~~~sh
   git clone https://github.com/BonzTM/BananaFederation.git
   cd BananaFederation
   ~~~
2. Check out the release tag. For a `sha-` image, check out the commit in its tag.
   ~~~sh
   git checkout <release-tag-or-commit>
   ~~~

## Choose one PostgreSQL setup

**Warning.** Keep database owner credentials out of the bridge configuration.

**Warning.** The copy command replaces an existing environment file. Use an empty installation directory or preserve the current file first.

1. Create the private template copy with `install -m 600 .env.example .env`.

Keep the same `COMPOSE_FILE` value in `.env` and in your shell. Include `archive.yml` and `dashboard.yml` when you use those overrides. For example, on Linux with the bundled database and both overrides, save `COMPOSE_FILE=docker-compose-aio.yml:archive.yml:dashboard.yml`. Otherwise a new shell can select a different project or omit an override.

### New database with Compose

**Warning.** The [bootstrap](../deploy/init-postgres.sql) runs only on an empty database volume. Changing a password file later does not rotate the login.

1. Generate two different random single-line passwords in separate private files outside the checkout.
2. Export `BF_ADMIN_PASSWORD_PATH` in the shell with the absolute path to the administrator file.
3. Export `BF_BRIDGE_PASSWORD_PATH` with the absolute path to the bridge file.
4. Allow the PostgreSQL container user, UID and GID 70, to read both files and the initialization SQL.
5. Allow UID 1000 to read only the bridge password file. For example, as root:
   ~~~sh
   chown 70:70 "$BF_ADMIN_PASSWORD_PATH"
   chmod 400 "$BF_ADMIN_PASSWORD_PATH"
   chown 1000:70 "$BF_BRIDGE_PASSWORD_PATH"
   chmod 440 "$BF_BRIDGE_PASSWORD_PATH"
   ~~~
6. Leave `BF_DB_PASS` empty in `.env`.
7. Set `export COMPOSE_FILE=docker-compose-aio.yml` in this shell.

If PostgreSQL cannot read a password file, the first start fails. PostgreSQL logs `could not open file "/run/secrets/bridge_password" for reading: Permission denied`. The bridge logs `password authentication failed for user "bananafederation_user"`. PostgreSQL can still report healthy.

**Warning.** The next command deletes the database volume. Use it only on a fresh installation that never started correctly.

Correct the file permissions. Then remove the failed installation with `docker compose down -v` and [start again](#start-and-link).

[All-in-one Compose](../docker-compose-aio.yml) sets the database host, port, database name, user and password file. The administrator file is mounted only in PostgreSQL.

### Existing PostgreSQL server

1. Create an empty dedicated database.
2. Grant a dedicated login CONNECT on the database and USAGE and CREATE on its public schema.
3. Set `BF_DB_HOST`, `BF_DB_PORT`, `BF_DB_NAME` and `BF_DB_USER` in `.env`.
4. Set `BF_DB_PASS` or mount a secret at `BF_DB_PASS_FILE`.
5. Set `export COMPOSE_FILE=docker-compose.yml`.

Use a host reachable from inside the bridge container. The [bridge-only service](../docker-compose.yml) persists `/config` and publishes no ports.

<a id="settings"></a>
## Configure `.env`

1. Set `BF_DISCORD_TOKEN` and `BF_FLUXER_TOKEN` in `.env` or use [secret files](configuration.md#file-settings-and-modes).
2. Set `BF_DISCORD_APP_ID` and `BF_FLUXER_APP_ID` for invites.
3. For self-hosted Fluxer, set `BF_FLUXER_BASE_URL` to the web origin.
4. Check that UID 1000 can write to `/config`.

<a id="start-and-link"></a>
## Start and check

1. Validate with `docker compose config -q`.
2. Start with `docker compose up -d`.
3. Inspect `docker compose logs bananafederation` for `Database migrations up to date.` and both bot invite links. A fresh database runs base migrations through `00005-webhook-token-pending.js`.
4. Install each bot in its intended server using the logged link.
5. Verify [effective permissions](#permissions-by-feature) in both test channels.

If the bridge container keeps restarting, read the last `[ERROR]` line in the logs. An invalid Discord token logs `An invalid token was provided.` Correct the setting and run `docker compose up -d` again. The readiness check cannot run while the container restarts.

### Check readiness

Use your configured metrics port if different. Expect 204. For 503 see [diagnostics](operations.md#diagnostics).

    docker compose exec bananafederation node -e "fetch('http://127.0.0.1:9091/readyz').then(r=>{console.log(r.status);process.exit(r.status===204?0:1)})"

## Link servers and channels

**Warning.** Linking activates live relay even with add-ons disabled. Use private channels with matching audiences. Each server needs someone with Manage Guild (Manage Server) to approve the bridge. Channel linking requires Manage Webhooks.

1. [Link the servers](commands.md#link-two-servers).
2. [Link the private channels](commands.md#link-a-channel-pair).
3. Check both directions with a message, reply, file, edit and deletion.

## Optional features

Set `BF_ADDONS_ENABLED=true` for server sync, history, identity, archive, name sync, message ownership or the [AFK mover](operations.md#afk-mover). Choose features in [configuration](configuration.md#optional-features). Check [what each feature changes](operations.md#write-boundaries) before recreating the service.

A dry-run previews server changes. Apply mode makes them. The ordinary relay sends messages in both modes.

### Typing indicators

Set `BF_RELAY_TYPING=true` and recreate the service for [bot typing](configuration.md#file-settings-and-modes).

### Dashboard

Follow [dashboard setup](dashboard.md) for OAuth and private access.

### Archive

**Warning.** The archive stores personal data even in dry-run. Review [privacy](privacy.md) first. Use one writer and a private path without symlinks.

1. Add this volume in a Compose override named `archive.yml`. The service root filesystem is read-only.

```yaml
services:
  bananafederation:
    volumes:
      - bananafederation_archive:/archive
volumes:
  bananafederation_archive:
```

2. Include the override with `export COMPOSE_FILE="$COMPOSE_FILE:archive.yml"` on Linux.
Keep the override in the Compose file list whenever you manage this installation.

**Warning.** Use this only on the fresh archive volume. Never change ownership of the PostgreSQL volume or Docker’s parent directory.

3. Give the service user ownership of the empty archive directory. This one-off container adds only the capability needed to change ownership.

```sh
docker compose run --rm --no-deps --user 0 --cap-add CHOWN --entrypoint chown bananafederation 1000:1000 /archive
```

4. Set `BF_ARCHIVE_DIR=/archive`.
5. Set `BF_ADDONS_ENABLED=true` and `BF_ADDON_ARCHIVE=true`.
6. Recreate the service with `docker compose up -d bananafederation`.

<a id="optional-add-ons-and-fluxer-database-access"></a>
### Fluxer database features

These features depend on the Fluxer release. Use a release from the [compatibility list](compatibility.md).

#### Name sync

**Warning.** Name maintenance can modify Fluxer data. Apply mode can also change community structure. Review the [write boundaries](operations.md#write-boundaries) first. Never supply the Fluxer owner login to the bridge.

Name sync updates names on older Discord messages in Fluxer. Enable the archive to include live messages and threads. Without it, only messages brought over by history import qualify.

In the Fluxer database, run `SELECT to_regclass('public.fluxer_kv');`. A null result means the table is missing. Confirm that Fluxer uses this table before continuing. Stop if the installer reports `relation "public.fluxer_kv" does not exist` or the bridge reports `storage_contract missing` or `missing relation or columns for public.fluxer_kv`. See [storage checks](operations.md#name-sync-storage-checks).

**Warning.** Never pass passwords through the installer. It rejects privileged roles and memberships. Use the Fluxer owner's interactive psql session.

1. Create a dedicated login.

```sql
CREATE ROLE bananafederation_bridge LOGIN;
\password bananafederation_bridge
```

**Warning.** The default installer removes rotation and ownership across registered servers. Preserve required options on every run.

2. [Install restricted access](operations.md#enhanced-fluxer-access) for each linked server.
3. Set `BF_FLUXER_DB_HOST`, `BF_FLUXER_DB_PORT`, `BF_FLUXER_DB_NAME`, `BF_FLUXER_DB_USER` and `BF_FLUXER_DB_PASS` or `BF_FLUXER_DB_PASS_FILE`.
4. Enable `BF_ADDON_GUILD_SYNC=true` and `BF_ADDON_NAME_SYNC=true` with add-ons enabled.
5. Recreate the bridge with `docker compose up -d bananafederation`.
6. Run `docker compose logs bananafederation`. On first setup, look for `00023-history-results` in `[addons] Applied migrations:`. The bridge creates ownership tables even when transfers are off.
7. As the Discord server owner or `BF_DISCORD_OWNER_ID`, run `!b sync channel here` in a private Discord channel that the bridge does not relay.
8. Run `!b sync status` there to review the proposed changes from Discord to Fluxer.

**Warning.** Allowing changes can also activate other servers that already selected apply mode. Check all linked servers first.

9. Set `BF_ADDONS_ALLOW_APPLY=true` only after approval.
10. Run `docker compose up -d bananafederation`.
11. Run `!b sync mode apply` in the approved server’s admin channel.

#### Webhook token rotation (optional)

A webhook lets the bridge post in a channel. Rotate its secret token to replace a leaked credential while keeping control of earlier messages.

- The bridge creates the storage it needs on its own when it starts. You do not run anything for it.
- Rotation also needs the installer option `-v webhook_rotation=on`. Turn the option on only for the maintenance window. Run the installer again without it afterwards.
- For the procedure, see [Rotate a Fluxer webhook token](operations.md#rotate-a-fluxer-webhook-token).

#### Message ownership (optional)

Message ownership makes linked members the authors of the Fluxer copies of their Discord messages. After the transfer, they can edit and delete those copies on Fluxer.

**Warning.** With ownership installed, anyone who controls the bridge host can make text appear under a real member's name and avatar. Turn it on only if you administer the Fluxer instance. Read [Message ownership](operations.md#message-ownership) first and tell your members before you start.

Ownership has these requirements.

- Self-hosted Fluxer and the restricted Fluxer database login from Name sync.
- `BF_ADDONS_ENABLED`, `BF_ADDON_IDENTITY` and `BF_ADDON_NAME_SYNC` set to `true`. With add-ons enabled, startup fails if ownership lacks identity or name sync.
- `BF_ADDON_ARCHIVE=true` if you want live and thread copies transferred. Without the archive, the bridge transfers only copies made by history import.

**Warning.** Every installer run without `-v message_ownership=on` removes ownership for all registered servers. Add the option to every run while you use ownership.

**Warning.** Start the target bridge image before you run its installer. If you run the target installer first, the older image pauses message transfers.

1. Start the target image.
2. [Copy the installer out of that image](operations.md#enhanced-fluxer-access).
3. As the Fluxer database owner, run the installer once for each linked server with `-v message_ownership=on`. If you use rotation, also add `-v webhook_rotation=on`.
4. In `.env`, set `BF_ADDONS_MODE=dry-run` and `BF_ADDONS_ALLOW_APPLY=false`.
5. Set `BF_ADDON_MESSAGE_OWNERSHIP=true`.
6. Recreate the bridge with `docker compose up -d bananafederation`.
7. Continue with [Enable ownership](operations.md#enable-ownership) to review the preview and allow transfers.

To go back to the prior image, follow [Upgrade or roll back post ownership](operations.md#upgrade-or-roll-back-post-ownership).

<a id="from-sqlite"></a>
## Moving from SQLite

**Warning.** BananaFederation cannot read SQLite. There is no supported automatic conversion. The SQLite file holds server and channel links, message links and queued deliveries. Starting fresh loses those message links. Edits and deletes of old messages will stop mirroring.

1. Let the old bridge drain its queue.
2. Stop it.
3. Back up the SQLite file. Remaining queued work stays there.
4. [Install with PostgreSQL](#configure-the-bots).
5. Link the servers and channels again.

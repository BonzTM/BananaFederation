# Move from Bifröst to BananaFederation

Operators should keep existing names during cutover. If your bridge used SQLite, follow the [SQLite installation instructions](installation.md#from-sqlite) instead of the PostgreSQL cutover below.

## From PostgreSQL

This procedure covers a PostgreSQL bridge and optional name sync on self-hosted Fluxer.

On the Docker host, open the existing bridge project directory. Replace each placeholder in angle brackets before running a command.

Skip the Fluxer database steps if you never installed the SQL integration. Otherwise, use the existing Fluxer project name and Compose file for Fluxer commands. When PostgreSQL runs in Compose, `docker compose exec` passes the SQL file from the host through standard input. If the host can reach PostgreSQL directly, run [psql on the host](operations.md#enhanced-fluxer-access) with the same installer variables and local SQL file.

## Before you start

**Warning.** Two writers can duplicate messages. Never run the old and BananaFederation at the same time. A rollback loses bridge records created after the backup. Choose a quiet period for the cutover.

1. [Pull a pinned image](installation.md#container-images) or [build and verify the target image](../CONTRIBUTING.md#build-an-isolated-candidate).
2. Record the running image’s repository and digest, service names, mounts and secret locations.
3. Retain the old image and a private copy of the existing Compose configuration.
4. Check the [configuration defaults](configuration.md) against the table below.

| Setting | Old default | Target default |
| --- | --- | --- |
| `BF_DB_NAME` | `bifrost` | `bananafederation` |
| `BF_DB_USER` | `root` | `bananafederation_user` |
| `BF_CONFIG_PATH` outside Docker | `./config` | `./config/bananafederation` |
| `BF_FLUXER_DB_USER` | `bifrost_bridge` | `bananafederation_bridge` |

Set the old value explicitly wherever you relied on a default. Keep every existing `BF_*` value. For example, a deployment may use `BF_DB_NAME=bifrost` and `BF_DB_USER=bifrost`. Keep the existing volume names, Compose project, shared Fluxer network, secrets and `*_FILE` paths.

### Back up both projects

**Warning.** Protect the dumps and snapshots as secrets. Host redirection overwrites existing files. Use fresh filenames for the final stopped backups. The Fluxer schema dump excludes message data.

1. Restrict backup files with `umask 077`.
2. Dump the bridge database to the host.

   ```sh
   docker compose exec -T <postgres-service> pg_dump -U <bridge-user> -Fc -d <bridge-db> > bridge.dump
   ```

3. Dump the old Fluxer schema as its owner.

   ```sh
   docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <fluxer-postgres-service> pg_dump -U <fluxer-owner> -Fc -d <fluxer-db> -n bifrost > schema.dump
   ```

4. Snapshot the config and archive storage, preserving ownership for each named volume or host path.
5. Rehearse the [coordinated restore](operations.md#coordinated-backup-and-restore) in isolation.

## Cut over

1. Tell the community the bridge will be down for a short time. Catch-up can copy eligible messages posted during downtime after the bridge restarts.
2. Stop only the bridge with `docker compose stop <bridge-service>`.
3. Repeat the backups at this stopped point. Substitute the stopped backup filenames for `bridge.dump` and `schema.dump` throughout rollback.
4. Change only the bridge service’s image reference to the verified BananaFederation image.
5. Confirm UID 1000 can read the database password file if used.
6. Run the read-only check through Compose using the service’s networks, environment and mounted secrets.

   ```sh
   docker compose run --rm --no-deps <bridge-service> node dist/tools/queueReview.js --preflight
   ```

| Exit | Action |
| --- | --- |
| 0 | No duplicate keys. Check for relay `00002-add-channel-link-indexes.js` and, if enabled before cutover, add-on `00016-native-history`. Investigate unexpected ledgers before proceeding. Review remaining queued messages for prior delivery. |
| 1 | Inspection failed. Check the reported class and code, connection settings, secret access and schema. Correct the problem and rerun. |
| 2 | Duplicate direction/source ID groups block relay 00003. Preserve the rows. Reconcile delivery evidence before resolving conflicts. Rerun the check. |

### Check the migration ledgers

Run these read-only queries on the bridge database. Skip the second if add-ons were never enabled.

```sql
SELECT name FROM "SequelizeMeta" ORDER BY name;
SELECT name FROM addon_migrations ORDER BY name;
```

### Upgrade the Fluxer functions

**Warning.** Stop on any SQL error. If both schemas exist, inspect them before continuing. Keep `BF_FLUXER_DB_USER=bifrost_bridge`. A manual [role rename](https://www.postgresql.org/docs/16/sql-alterrole.html) clears an MD5 password.

The SQL must come from the same image that will run. Use its immutable digest or local image ID for `<new-image>`. Extract both files into a private directory on the Docker host. Stop if any command fails. Keep the same shell for the following steps.

```sh
sql_dir=$(mktemp -d)
docker run --rm --network none --entrypoint cat <new-image> /app/deploy/migrate-from-bifrost.sql > "$sql_dir/migrate-from-bifrost.sql"
docker run --rm --network none --entrypoint cat <new-image> /app/deploy/fluxer-bridge.sql > "$sql_dir/fluxer-bridge.sql"
```

Alternatively, set `sql_dir` to the absolute path of `deploy/` in a clean checkout of the exact commit used to build the image.

1. Run the schema migration as the Fluxer owner.

   ```sh
   docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <fluxer-postgres-service> psql -X -U <fluxer-owner> -d <fluxer-db> < "$sql_dir/migrate-from-bifrost.sql"
   ```

**Warning.** By default the installer removes both ownership and token rotation for all registered servers. Preserve the matching [installer options](operations.md#enhanced-fluxer-access) on every run if required.

2. Run the installer from the target image once per linked Fluxer server using its [server and bot IDs](operations.md#enhanced-fluxer-access).

   ```sh
   docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <fluxer-postgres-service> psql -X -U <fluxer-owner> -d <fluxer-db> -v bridge_role=bifrost_bridge -v guild_id=<guild-id> -v bot_id=<bot-id> < "$sql_dir/fluxer-bridge.sql"
   ```

### Fix storage ownership

**Warning.** Never change ownership of PostgreSQL storage or the Docker volume parent directory. A mistyped volume name can create an empty volume. Omit the archive mount and argument if unused.

1. Check named volumes with `docker volume ls`. Compose normally prefixes each name with the project name.
2. Use the matching command for each named volume or host path.

   Named volumes:

   ```sh
   docker run --rm --user 0 -v <config-volume>:/c -v <archive-volume>:/a <new-image> chown -R 1000:1000 /c /a
   ```

   Host paths, as root:

   ```sh
   chown -R 1000:1000 <config-path> <archive-path>
   ```

3. Confirm UID 1000 can read the mounted secrets.

### Start and verify

**Warning.** [Relay catch-up](design/relay-catch-up.md#settings) defaults to on. On first start it can copy messages posted during downtime. The defaults are 24 hours (`BF_RELAY_CATCH_UP_MAX_AGE_HOURS`) and 100 messages per page per channel and direction (`BF_RELAY_CATCH_UP_MAX_MESSAGES`). Later passes can fetch more pages.

After a rollback, the restored database lacks links created during the first attempt. Catch-up can copy those messages again. Set `BF_RELAY_CATCH_UP=false` for the second attempt’s first start to prevent that replay. Review the gap before re-enabling catch-up.

**Warning.** Finish every backup and close all open sessions on the bridge database before the first start. Migration `00004` builds the [message link index](operations.md#message-link-index) concurrently. If another transaction blocks it for 10 seconds, PostgreSQL cancels the build and the bridge exits. Clear the blocker before restarting. The next start repairs any invalid index from the interrupted build and retries.

1. Start one instance with `docker compose up -d --no-deps <bridge-service>`.
2. Inspect `docker compose logs <bridge-service>` for the three base migrations.

   ```text
   Applying 3 pending database migrations: 00003-relay-recovery.js, 00004-message-link-channel-index.js, 00005-webhook-token-pending.js
   Database migrations up to date.
   ```

3. With `BF_ADDONS_ENABLED=true` and the previous add-on ledger at `00016-native-history`, check for this line next.

   ```text
   [addons] Applied migrations: 00017-identity-cleanup, 00018-thread-recovery, 00019-archive-review, 00020-history-outcomes, 00021-ownership, 00022-thread-ownership, 00023-history-results
   ```

Only `BF_ADDONS_ENABLED` gates add-on migrations. Individual feature switches do not. On failure, look for both messages:

```text
[addons] Add-on migrations failed. Add-ons stay off; the relay keeps running.
[addons] Add-ons are off because their migrations failed. The relay keeps running.
```

Stop and roll back if the community needs the add-ons. Otherwise, leave the relay running while you investigate. Continuing to relay increases the rollback loss window.

4. Check [readiness and add-on health](operations.md#diagnostics).
5. Send a private test message in each direction.
6. Edit each message.
7. Delete both messages.
8. With name sync on, change a Discord display name and check that the name on that member's Fluxer copies follows.
9. Roll back promptly if a check fails. The longer BananaFederation runs, the more a rollback loses.

Update monitoring queries from `bifrost_*` to `bananafederation_*`. Dashboard users must sign in once because `bifrost.sid` became `bananafederation.sid`. Webhooks created after cutover use `BananaFederation · Discord bridge for …` or `BananaFederation · Fluxer bridge for …`. Review filters that depend on display names.

## Roll back

**Warning.** Restoring the stopped backups loses post-cutover messages and links from the bridge database. Copies can remain on either platform. The old bridge may repeat sends or miss edits. Restoring the Fluxer schema cannot undo message, thread or search changes. Decide promptly.

1. Stop BananaFederation with `docker compose stop <bridge-service>`.
2. Preserve the failed state for reconciliation.
3. If the schema rename succeeded, isolate the target schema before restoring the old one. Renaming alone retains grants. As Fluxer owner, revoke the bridge login’s schema access and move the schema to an unused name. Use the actual bridge role if different.

   ```sh
   docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <fluxer-postgres-service> psql -X -v ON_ERROR_STOP=1 -U <fluxer-owner> -d <fluxer-db> -c 'REVOKE USAGE ON SCHEMA bananafederation FROM bifrost_bridge; ALTER SCHEMA bananafederation RENAME TO bananafederation_failed'
   ```

4. If `bifrost` is absent, restore the previous bridge's schema, its three functions, grants and approved targets from the stopped dump. The previous bridge uses only the `bifrost` schema. It does not read `bananafederation_failed` or `storage_contract()`. Do not run any installer for this rollback. Keep `bananafederation_failed` isolated until reconciliation is finished.

   ```sh
   docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <fluxer-postgres-service> pg_restore --exit-on-error -U <fluxer-owner> -d <fluxer-db> < schema.dump
   ```

**Warning.** The next command drops and recreates the database named in the dump. Confirm the bridge PostgreSQL service, stopped backup and administrator privileges first. Close other bridge database connections.

5. Restore the bridge database through the maintenance database.

   ```sh
   docker compose exec -T <postgres-service> pg_restore --exit-on-error --clean --create -U <bridge-db-admin> -d postgres < bridge.dump
   ```

6. Restore the matching config and archive snapshots.
7. Restore the original Compose settings with `image: <old-repository>@sha256:<recorded-digest>`.
8. Start the old bridge with `docker compose up -d --no-deps <bridge-service>`.
9. Check both directions and name sync.

## Finish the rename (optional)

The bridge works with the old names. To change them, move to a separate Compose project after the cutover above. This example uses Linux, Bash, local Docker volumes, rsync, the [bundled database](installation.md#choose-one-postgresql-setup), the archive and one registered Fluxer server. Omit archive commands if unused. Without Fluxer database access, omit the Fluxer checks and role changes.

**Warning.** Rehearse on isolated copies first. Keep the old containers, volumes, image, settings, credentials and [verified backups](operations.md#coordinated-backup-and-restore). Disable scheduled starts and deployment automation. **Never start the old containers while the replacement runs.** Both bridges could deliver the same messages.

The new PostgreSQL major version must match or exceed the old one. An older `pg_restore` may not understand a newer dump.

### Prepare without interrupting chat

**Warning.** Without a saved project name and file list, a later Compose command can start a second bot with the same token and empty volumes. The `-p` flag takes priority over `COMPOSE_PROJECT_NAME`, which takes priority over the Compose file’s `name:` (`bananafederation-aio` here).

1. Prepare a separate directory with the same verified image, Compose files, private environment file and secret mounts. Preserve the network that reaches Fluxer. Keep the original directory intact for rollback. Use absolute secret paths and a fresh `.env` copy. In the target directory’s `.env`, set `COMPOSE_PROJECT_NAME=bananafederation` and `COMPOSE_FILE=docker-compose-aio.yml:archive.yml`. Adjust the list for the archive, dashboard and Fluxer network overrides you use.
2. In the target configuration set `BF_DB_HOST=postgres`, `BF_DB_PORT=5432`, `BF_DB_NAME=bananafederation`, `BF_DB_USER=bananafederation_user` and `BF_FLUXER_DB_USER=bananafederation_bridge`. Keep the Fluxer password unchanged.
3. Create two private files outside the checkout, each with a different random single-line password. Follow the [bundled database instructions](installation.md#new-database-with-compose) for file access. Leave `BF_DB_PASS` empty.
4. Open a dedicated Bash shell. Replace every placeholder below. Keep the same shell throughout. Record the private work path and nonsecret variables for rollback in case Bash exits on an error. Use a private, encrypted backup location outside both projects.

```bash
set -euo pipefail
umask 077
work=$(mktemp -d '<backup-directory>/rename.XXXXXXXX')
cd '<target-directory>'
unset COMPOSE_FILE COMPOSE_PROJECT_NAME
export BF_ADMIN_PASSWORD_PATH='<admin-password-file>'
export BF_BRIDGE_PASSWORD_PATH='<bridge-password-file>'
export BF_IMAGE='<verified-image-with-digest>'
oldbot='<old-bridge-container>'
olddb='<old-postgres-container>'
olduser='<old-database-login>'
oldname='<old-database>'
target() { docker compose -p bananafederation "$@"; }
fluxdb() {
  docker exec -i '<fluxer-postgres-container>' psql -X -qAt -v ON_ERROR_STOP=1 \
    -U '<fluxer-database-owner>' -d '<fluxer-database>' "$@"
}
counts() {
  docker exec -i "$1" psql -X -qAt -v ON_ERROR_STOP=1 -U "$2" -d "$3" <<'SQL'
SELECT format('SELECT %L, count(*) FROM public.%I', tablename, tablename)
FROM pg_tables WHERE schemaname='public' ORDER BY tablename
\gexec
SQL
}
target config -q
docker volume ls
```

5. Prevent both old containers from restarting after a reboot with `docker update --restart=no "$oldbot" "$olddb"`.
6. Confirm the project name and all target volumes are unused. Create the containers without starting them.

```bash
target up --no-start
target ps -a
docker volume ls --filter label=com.docker.compose.project=bananafederation
```

**Warning.** The following sync deletes destination files missing from the source. Verify each volume name and mount point. Never use database volumes here. This first copy can go stale while chat continues.

7. Copy the archive and configuration ahead of time.

```bash
oldarchive='<old-archive-volume>'
oldconfig='<old-config-volume>'
newarchive='<target-archive-volume>'
newconfig='<target-config-volume>'
newdbvol='<target-postgres-volume>'
copy_volume() {
  local source destination
  source=$(docker volume inspect -f '{{.Mountpoint}}' "$1")
  destination=$(docker volume inspect -f '{{.Mountpoint}}' "$2")
  test -n "$source" && test -n "$destination" || return 1
  test "$source" != "$destination"
  sudo rsync -a --delete "$source/" "$destination/"
}
copy_volume "$oldarchive" "$newarchive"
copy_volume "$oldconfig" "$newconfig"
```

6. Check the registration and password type. These checks require an authorized database administrator. They return no password. Stop if there is more than one server, the target login exists or the password is not SCRAM. Renaming a role clears an MD5 password.

```bash
test "$(fluxdb -c 'SELECT count(*) FROM bananafederation.allowed_guilds')" = 1
guild=$(fluxdb -c 'SELECT guild_id FROM bananafederation.allowed_guilds')
bot=$(fluxdb -c 'SELECT bot_id FROM bananafederation.allowed_guilds')
scram_check() {
  test "$(fluxdb -c "SELECT rolpassword LIKE 'SCRAM-SHA-256\$%' FROM pg_authid WHERE rolname='bifrost_bridge'")" = t
}
scram_check
test "$(fluxdb -c "SELECT count(*) FROM pg_roles WHERE rolname='bananafederation_bridge'")" = 0
docker run --rm --network none --entrypoint cat "$BF_IMAGE" /app/deploy/fluxer-bridge.sql > "$work/installer.sql"
```

### Stop and transfer the data

**Warning.** Stop all bridge maintenance jobs. Prevent other clients from writing to the old bridge database. Stop on any command failure. Keep the private working directory and shell settings for recovery.

1. Stop the bridge before counting rows or taking the final dump. Save the two migration names for comparison. Omit the `addon_migrations` query here and below if add-ons were never enabled.

```bash
docker stop "$oldbot"
test "$(docker inspect -f '{{.State.Running}}' "$oldbot")" = false
counts "$olddb" "$olduser" "$oldname" > "$work/before"
test -s "$work/before"
docker exec "$olddb" psql -X -At -U "$olduser" -d "$oldname" \
  -c 'SELECT max(name) FROM "SequelizeMeta"' -c 'SELECT max(name) FROM addon_migrations'
docker exec "$olddb" pg_dump -U "$olduser" -d "$oldname" -Fc --no-owner --no-acl > "$work/bridge.dump"
test -s "$work/bridge.dump"
```

2. Stop the old database. Repeat both volume copies to include the last changes.

```bash
docker stop "$olddb"
test "$(docker inspect -f '{{.State.Running}}' "$olddb")" = false
copy_volume "$oldarchive" "$newarchive"
copy_volume "$oldconfig" "$newconfig"
```

3. Start only the replacement database. Verify its public schema contains no tables.

```bash
target up -d --wait --wait-timeout 120 postgres
db=$(target ps -q postgres)
appdb() {
  docker exec -i "$db" psql -X -qAt -v ON_ERROR_STOP=1 -U bananafederation_user -d bananafederation "$@"
}
test "$(appdb -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0
```

4. Restore as the restricted application login. Omitting owners and grants lets this login own the restored tables. Stop if any table count differs.

```bash
docker exec -i "$db" pg_restore --exit-on-error --no-owner --no-acl \
  -U bananafederation_user -d bananafederation < "$work/bridge.dump"
appdb -c 'ANALYZE'
counts "$db" bananafederation_user bananafederation > "$work/after"
diff -u "$work/before" "$work/after"
appdb -c "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname='public'"
appdb -c 'SELECT max(name) FROM "SequelizeMeta"' -c 'SELECT max(name) FROM addon_migrations'
```

Expect only `bananafederation_user` as table owner. Compare both migration names with the source. Skip the second ledger query if add-ons were never enabled.

### Rename the Fluxer login

**Warning.** Preserve the current installer options. Omitting an option removes that access for every registered server. Never pass a password to the installer.

1. Start with an empty option list. Uncomment only the options already in use. Rotation should normally be off outside maintenance.

```bash
options=()
# options+=(-v message_ownership=on)
# options+=(-v webhook_rotation=on)
scram_check
fluxdb -c 'ALTER ROLE bifrost_bridge RENAME TO bananafederation_bridge'
fluxdb -v bridge_role=bananafederation_bridge -v guild_id="$guild" -v bot_id="$bot" \
  "${options[@]}" < "$work/installer.sql"
```

2. Verify the grants before allowing traffic.

```bash
fluxdb <<'SQL'
SELECT p.proname, has_function_privilege('bananafederation_bridge',p.oid,'EXECUTE'),
       has_function_privilege('public',p.oid,'EXECUTE')
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='bananafederation' ORDER BY 1;
SELECT has_table_privilege('bananafederation_bridge','public.fluxer_kv','SELECT');
SQL
```

Expect five executable functions for the bridge, plus two for ownership and one for rotation if enabled. PUBLIC must have zero. The direct table check must return `f`.

### Verify the replacement

**Warning.** The bridge can send missed messages immediately. A simple rollback is safe **only before live traffic has gone through the replacement**. Treat any external write or uncertain send as live traffic.

1. Confirm the old containers remain stopped.
2. Start the bridge and inspect the private logs.

```bash
target up -d --no-deps bananafederation
target logs --tail 100 bananafederation
target exec -T bananafederation node -e "fetch('http://127.0.0.1:9091/readyz').then(r=>{console.log(r.status);process.exit(r.status===204?0:1)})"
```

3. Expect 204 after startup. Adjust the port if necessary. Check for migration errors, [storage checks](operations.md#name-sync-storage-checks) and [add-on failures](operations.md#troubleshoot) before testing both directions.

### Return to the old project

**Warning.** After live traffic, stop both projects and use [coordinated recovery](operations.md#coordinated-backup-and-restore). The following commands discard the replacement database. Verify the volume name and preserve recovery evidence first.

If an error closed Bash, return to the target directory and restore the saved shell settings and variables. Define the helper functions again before running the rollback commands.

1. Remove only the replacement containers and replacement database volume.

```bash
target down
docker volume inspect "$newdbvol" --format '{{.Name}} {{.Labels}}'
```

2. After confirming that the volume belongs to the target PostgreSQL service, run `docker volume rm "$newdbvol"`.
3. Undo the role rename only if it succeeded. Restore the original installer and options if they changed.

```bash
fluxdb -c 'ALTER ROLE bananafederation_bridge RENAME TO bifrost_bridge'
```

4. Start the original database and wait for it to accept connections.

```bash
docker start "$olddb"
docker exec "$olddb" pg_isready -U "$olduser" -d "$oldname"
```

5. Only after success, run `docker start "$oldbot"` and repeat the readiness check on that container.

### Retire the old installation

**Warning.** Wait until rollback is unnecessary and an independent restore has passed. Removing volumes destroys their data. Verify the names against the original mounts. Never start the old project for cleanup.

1. Remove the stopped containers with `docker rm "$oldbot" "$olddb"`.
2. Remove only the retired volumes with `docker volume rm "$oldarchive" "$oldconfig" <old-postgres-volume>`.
3. Retire the original deployment files and obsolete secrets under your retention policy.

The rename leaves no separate old Fluxer login. If a separate replacement login was created instead, check that the old role is unused and owns nothing. As Fluxer administrator, remove its access. Stop if dependencies remain. Never drop the active role.

```bash
fluxdb -c 'ALTER ROLE bifrost_bridge NOLOGIN' \
  -c 'REVOKE USAGE ON SCHEMA bananafederation FROM bifrost_bridge' \
  -c 'DROP ROLE bifrost_bridge'
```

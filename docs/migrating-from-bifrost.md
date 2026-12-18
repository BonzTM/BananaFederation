# Move from Bifröst to BananaFederation

If your bridge used SQLite, follow the [SQLite installation instructions](installation.md#from-sqlite) instead of the PostgreSQL cutover below.

## From PostgreSQL

This procedure covers a PostgreSQL bridge and optional name sync on self-hosted Fluxer.

Run commands from the existing bridge Compose project on the Docker host. Replace angle-bracket placeholders before running commands. Use the existing Fluxer project’s Compose file and project name for Fluxer commands. Omit those steps if you never installed the SQL integration. For standalone PostgreSQL, run the same PostgreSQL tools directly against the corresponding server.

## Before you start

**Warning.** Two writers can duplicate messages. Never run the old and the new bridge at the same time. A rollback loses bridge records created after the backup. Choose a quiet period for the cutover.

1. [Pull a pinned image](installation.md#container-images) or [build and verify the new image](../README.md#build-an-isolated-candidate).
2. Record the running image’s repository and digest, service names, mounts and secret locations.
3. Retain the old image and a private copy of the existing Compose configuration.
4. Check the [changed defaults](../src/core/config/env.ts) below.

| Setting | Old default | New default |
| --- | --- | --- |
| `BF_DB_NAME` | `bifrost` | `bananafederation` |
| `BF_DB_USER` | `root` | `bananafederation_user` |
| `BF_CONFIG_PATH` outside Docker | `./config` | `./config/bananafederation` |
| `BF_FLUXER_DB_USER` | `bifrost_bridge` | `bananafederation_bridge` |

Set the old value explicitly wherever you relied on a default. Keep every existing `BF_*` value. For example, a deployment may use `BF_DB_NAME=bifrost` and `BF_DB_USER=bifrost`. Keep the existing volume names, Compose project, shared Fluxer network, secrets and `*_FILE` paths.

### Back up both projects

**Warning.** Protect the dumps and snapshots as secrets. Host redirection overwrites existing files. Use fresh filenames for the final stopped backups. The Fluxer schema dump excludes message data.

1. Restrict new backup files with `umask 077`.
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
5. Confirm UID 1000 can read the database password file if used. Run the [read-only check](../src/tools/reviewDatabase.ts) through Compose using the service’s networks, environment and mounted secrets.

   ```sh
   docker compose run --rm --no-deps <bridge-service> node dist/tools/queueReview.js --preflight
   ```

| Exit | Action |
| --- | --- |
| 0 | No duplicate keys. Check for relay `00002-add-channel-link-indexes.js` and, if previously enabled, add-on `00016-native-history`. Investigate unexpected ledgers before proceeding. Review remaining queued messages for prior delivery. |
| 1 | Inspection failed. Check the reported class and code, connection settings, secret access and schema. Correct the problem and rerun. |
| 2 | Duplicate direction/source ID groups block relay 00003. Preserve the rows. Reconcile delivery evidence before resolving conflicts. Rerun the check. |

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

2. Run the version 2 installer once per linked Fluxer guild with its [guild ID and bot user ID](operations.md#enhanced-fluxer-access). By default it does not install the message-ownership function and removes any existing copy. To enable it later, follow [Message ownership](operations.md#message-ownership).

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

**Warning.** [Relay catch-up](../src/core/config/catchUp.ts) defaults to on and may be new to this deployment. On first start it can copy messages posted during downtime. The defaults are 24 hours (`BF_RELAY_CATCH_UP_MAX_AGE_HOURS`) and 100 messages per page per channel and direction (`BF_RELAY_CATCH_UP_MAX_MESSAGES`). Later passes can fetch more pages.

After a rollback, the restored database lacks links created during the first attempt. Catch-up can copy those messages again. Set `BF_RELAY_CATCH_UP=false` for the second attempt’s first start to prevent that replay. Review the gap before re-enabling catch-up.

**Warning.** Finish every backup and close all open sessions on the bridge database before the first start. Migration `00004` builds the [message link index](operations.md#message-link-index) concurrently. If another transaction blocks it for 10 seconds, PostgreSQL cancels the build and the bridge exits. Clear the blocker before restarting. The next start repairs any invalid index from the interrupted build and retries.

1. Start one instance with `docker compose up -d --no-deps <bridge-service>`.
2. Inspect `docker compose logs <bridge-service>` for both [base migrations](../src/core/db/migrator.ts).

   ```text
   Applying 2 pending database migrations: 00003-relay-recovery.js, 00004-message-link-channel-index.js
   Database migrations up to date.
   ```

3. With `BF_ADDONS_ENABLED=true` and the previous add-on ledger at `00016-native-history`, check for this line next.

   ```text
   [addons] Applied migrations: 00017-identity-cleanup, 00018-thread-recovery, 00019-archive-review, 00020-history-outcomes, 00021-ownership
   ```

Only `BF_ADDONS_ENABLED` gates [add-on migrations](../src/core/db/moduleMigrator.ts). Individual feature switches do not. On failure, look for both messages:

```text
[addons] Add-on migrations failed. Add-ons stay off; the relay keeps running.
[addons] Add-ons are off because their migrations failed. The relay keeps running.
```

Stop and roll back if the community needs the add-ons. Otherwise, leave the relay running while you investigate. Continuing to relay increases the rollback loss window.

4. Check [readiness and add-on health](operations.md#diagnostics).
5. Send, edit and delete a private test message in each direction.
6. With name sync on, change a Discord display name and check that the name on that member's Fluxer copies follows.
7. Roll back promptly if a check fails. The longer the new bridge runs, the more a rollback loses.

Update monitoring queries from `bifrost_*` to `bananafederation_*`. Dashboard users must sign in once because `bifrost.sid` became `bananafederation.sid`. New webhooks use `BananaFederation · Discord bridge for …` or `BananaFederation · Fluxer bridge for …`. Review filters that depend on display names.

## Roll back

**Warning.** Restoring the stopped backups loses post-cutover messages and links from the bridge database. Copies can remain on either platform. The old bridge may repeat sends or miss edits. Restoring the Fluxer schema cannot undo message, thread or search changes. Decide promptly.

1. Stop BananaFederation with `docker compose stop <bridge-service>`.
2. Preserve the failed state for reconciliation.
3. If the schema rename succeeded, isolate the new schema before restoring the old one. Renaming alone retains grants. As Fluxer owner, revoke the bridge login’s schema access and move the schema to an unused name. Use the actual bridge role if different.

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

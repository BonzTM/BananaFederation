# Isolated installation

**Warning.** These are development candidates. Keep the installation separate from existing bots, queues, webhooks, event streams, PostgreSQL databases and volumes. Never share a Discord or Fluxer application registration with a running bridge. Registration tokens permit real writes. A second writer can duplicate deliveries.

For tests without platform access, follow [Build an isolated candidate](../README.md#build-an-isolated-candidate). Those checks create their own disposable fixtures. They do not need a local `.env`.

## Choose a Compose file

| File | Use |
| --- | --- |
| [docker-compose.yml](../docker-compose.yml) | Existing, dedicated empty PostgreSQL database. Configure the database host, port, name and restricted login in the private environment. Only the bridge runs. |
| [docker-compose-aio.yml](../docker-compose-aio.yml) | New PostgreSQL 16 service and local bridge. The database has an internal network and no published port. [Initialization](../deploy/init-postgres.sql) grants the bridge login access to its own schema. |
| [docker-compose-dev.yml](../docker-compose-dev.yml) | Development build with a separate project name and SQLite file. Add-ons are disabled. Starting this build with real bot tokens still activates the base relay. |

The standard and all-in-one configurations use `BF_IMAGE` or a previously built local `bananafederation:local` image. They never pull an application image automatically. The intended release registry is `ghcr.io/bonztm/bananafederation`. No registry artifact is required to run these checks.

## Prepare a private test installation

1. Build and verify the candidate from [the repository root](../README.md#verification). Record the exact commit, lockfile and local image ID. Keep logs private.
2. Create a private `.env` from [the example](../.env.example). Set permissions to 0600. Use dedicated test credentials. Prefer supported `_FILE` settings with read-only mounts. A host filename alone is inaccessible inside a container.
3. Set `BF_IMAGE` to the verified local image ID in the invoking shell. Avoid putting administrative passwords in `.env`. Compose passes that file to the application.
4. For the all-in-one configuration, generate two different random passwords in separate files outside the checkout. Keep each on a single line. Set `BF_ADMIN_PASSWORD_PATH` and `BF_BRIDGE_PASSWORD_PATH` in the invoking shell to their absolute paths. The administrator file is mounted only in PostgreSQL. Leave `BF_DB_PASS` empty. Compose sets `BF_DB_PASS_FILE` on the bridge.
5. Restrict the secret directory to its owner. Confirm the PostgreSQL process can read both mounted secrets and the initialization SQL. Confirm UID 1000 can read the bridge secret. File-backed Compose secrets use host file permissions. The bootstrap script runs only on the first initialization of an empty volume. Changing a file does not rotate an existing database password.
6. Leave archive and enhanced database access disabled. When approved separately, give the archive an explicit persistent mount at `BF_ARCHIVE_DIR`. The default configuration persists only `/config` and the all-in-one database.
7. Validate the selected file with `docker compose -f docker-compose-aio.yml config -q` or its equivalent. Avoid printing rendered configuration. The base files expose no host ports. Use a reviewed local override for a loopback-only dashboard or monitoring port.
8. Start only the approved isolated test installation with the selected Compose file. Verify private [health and diagnostics](operations.md#diagnostics) before linking any channel. Follow [the private channel check](../README.md#local-development).
9. Stop on any unexpected visibility, delivery, schema or permission change. Preserve the volumes. Use [the rollback procedure](operations.md#coordinated-backup-and-restore). Never delete a volume to fix a failed migration.

## Release boundary

Check-only CI builds and tests a local image. It cannot publish packages. A future release needs a distinct approval, a verified revision, license and artwork review, matching source, an immutable version and digest, and tested rollback. Compare the selected source, image labels and registry destination before granting any publication rights. Never repoint a stable tag at an unreviewed candidate.

# Fluxer compatibility

This page records each Fluxer server release that BananaFederation was verified with.

The same list is in [deploy/fluxer-compatibility.json](../deploy/fluxer-compatibility.json) for scripts. Every image carries that file at `/app/deploy/fluxer-compatibility.json`.

~~~sh
docker run --rm --network none --entrypoint cat "$BF_IMAGE" /app/deploy/fluxer-compatibility.json
~~~

## Verified releases

Database features are [name sync](installation.md#name-sync), [message ownership](operations.md#message-ownership) and [token rotation](operations.md#rotate-a-fluxer-webhook-token). They read and change Fluxer's own storage, so they depend on the Fluxer release.

| Fluxer release | BananaFederation | Verified | Relay and API features | Database features | History repair ID moves |
|---|---|---|---|---|---|
| `2026.1130.3209` | Pre-release build (`25d2ced`) | 2026-12-18 | Yes | Yes | Yes |
| `2026.1218.161330` | Pre-release build (`25d2ced`, `a96e8e3`) | 2026-12-18 | Yes | Yes | No |
| `2026.1219.53529` | Pre-release build (`a96e8e3`) | 2026-12-19 | Yes | Yes | No |
| `2026.1222.183518` | `1.0.0` | 2026-12-24 | Yes | Yes | No |
| `2026.1223.200053` | `1.0.0` | 2026-12-25 | Yes | Yes | No |
| `2026.1229.162338` | `1.0.1` | 2026-12-30 | Yes | Yes | No |
| `2026.1231.64307` | `1.0.2` | 2027-01-01 | Yes | Yes | No |

**Warning.** [Offline history repair](offline-history-repair.md) supports ID moves only on `2026.1130.3209`. On later releases, never run ID moves. The tool refuses them only when newer Fluxer tables contain records.

## What verified means

A release is listed after all three checks pass.

1. The Fluxer source of the release keeps the rules in the [storage contract](../src/modules/fluxer-db/contract.ts): key encoding, message buckets, table definitions and the code that writes the rows the bridge changes.
2. On a copy of a production Fluxer database upgraded to the release, the [installer](operations.md#fluxer-database-access), the [storage check](operations.md#name-sync-storage-checks), name maintenance, ownership transfer and its reversal, and token rotation pass.
3. The bridge runs against the release in production: both bots sign in, and the storage check passes.

The relay, server sync, history import and the other features that use only Fluxer's API do not read the Fluxer database. They were checked in step 3 only.

## Releases that are not listed

- Releases between two listed releases were not checked one by one.
- A newer release is not verified. Keep Fluxer pinned to a listed release until the list includes the new one.
- Releases of a hosted Fluxer service are not tracked here.

**Warning.** The storage check at startup compares column types and declared keys. It cannot tell whether stored fields still mean the same thing. Do not treat a passing storage check as proof for an unlisted release.

To try an unlisted release, rehearse on a restored copy first. Never test on the live database.

1. Restore the Fluxer and bridge backups to isolated storage with no route to either platform.
2. Start the new Fluxer release on the copy and wait until it is healthy.
3. Run the [installer](operations.md#fluxer-database-access) from your bridge image against the copy. Use your usual options and add `-v webhook_rotation=on`.
4. [Preview a token rotation](operations.md#preview-and-rotate) for all webhooks against both copies. A preview reads each stored webhook through the installed functions and changes nothing.
5. Stop if a step fails or a preview result is not `would_rotate`. Report the release and the failing step.

## Record a release

Maintainers change the list in one pull request.

1. Complete the checks in [What verified means](#what-verified-means).
2. Append the release to `fluxer.verified` in [deploy/fluxer-compatibility.json](../deploy/fluxer-compatibility.json). Keep the list in ascending order.
3. Add a row to [Verified releases](#verified-releases).
4. Update the newest verified release in the [README](../README.md#get-started).
5. Add a line under `Unreleased` in the [changelog](../CHANGELOG.md).
6. Run `corepack pnpm test`. The [compatibility test](../test/architecture/fluxer-compatibility.test.ts) fails when steps 2 to 4 disagree.

To drop a release, remove it from the list, the matrix and, if it was the newest, the README. Record it under `Removed` in the changelog.

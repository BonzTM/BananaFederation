# 1.0.2 Release Notes - 2026-12-31

BananaFederation 1.0.2 gives linked members their new messages on Fluxer within minutes and fixes two security advisories.
The [changelog](https://github.com/BonzTM/BananaFederation/blob/1.0.2/CHANGELOG.md) lists every change.

## Before you upgrade

**Warning.** Startup can send missed messages. Back up the installation and save the old image reference first.

From 1.0.0 or 1.0.1, this release has no database migration, no new Fluxer installer and no configuration change. It flags no risk that needs the [upgrade checks](https://github.com/BonzTM/BananaFederation/blob/1.0.2/docs/upgrade-checks.md).
Follow [Upgrade to a new image](https://github.com/BonzTM/BananaFederation/blob/1.0.2/docs/operations.md#upgrade-to-a-new-image).

From an older build or the previous bridge, read the [1.0.0 upgrade risks](https://github.com/BonzTM/BananaFederation/blob/1.0.2/docs/release-notes/RELEASE_NOTES_1.0.0.md#upgrade-risks) first.

## Changes

- The archive checks a channel or thread seconds after a new Discord message. Before, it checked only every 30 minutes. The regular check still runs and covers anything missed.
- [Message ownership](https://github.com/BonzTM/BananaFederation/blob/1.0.2/docs/operations.md#enable-ownership) waits one minute before it transfers a new message, instead of ten. Transfers need the archive, so both changes together shorten the wait. Members must still reload Fluxer to see the change.
- The gateway connections use `ws` 8.23.4, without GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525.
- The [compatibility record](https://github.com/BonzTM/BananaFederation/blob/1.0.2/docs/compatibility.md) adds Fluxer `2026.1229.162338`. It was verified with BananaFederation 1.0.1.

**Privacy.** With the archive on, a Discord message deleted soon after posting can now be stored briefly before its removal. If the bridge is offline at the deletion, the stored copy can remain.

[Offline history repair](https://github.com/BonzTM/BananaFederation/blob/1.0.2/docs/offline-history-repair.md) still supports ID moves only on Fluxer `2026.1130.3209`.

## Get the image

**Warning.** Pin the image by digest. This stable release also moves `latest`, and a later release moves it again.

1. Open the successful [publishing run](https://github.com/BonzTM/BananaFederation/actions/workflows/image.yml) for release `1.0.2`.
2. Copy the image reference with its tag and digest from the run summary.
3. Set and pull the image.
   ~~~sh
   export BF_IMAGE='ghcr.io/bonztm/bananafederation:1.0.2@sha256:<digest>'
   docker pull "$BF_IMAGE"
   ~~~

## Roll back

From 1.0.2 to 1.0.1 or 1.0.0, set the saved image reference and start the bridge again. These releases use the same database schema. Completed ownership transfers stay with their members.

## Verification

The [verification workflow](https://github.com/BonzTM/BananaFederation/actions/workflows/code-quality.yml) runs on the release commit. It covers the source and dashboard checks, the PostgreSQL integration and restore tests, and the offline image checks.

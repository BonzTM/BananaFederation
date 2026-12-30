# 1.0.1 Release Notes - 2026-12-30

BananaFederation 1.0.1 updates the base image and the Fluxer compatibility record. The bridge code is the same as in 1.0.0.
The [changelog](https://github.com/BonzTM/BananaFederation/blob/1.0.1/CHANGELOG.md) lists every change.

## Before you upgrade

**Warning.** Startup can send missed messages. Back up the installation and save the old image reference first.

From 1.0.0, this release has no database migration, no new Fluxer installer and no configuration change. It flags no risk that needs the [upgrade checks](https://github.com/BonzTM/BananaFederation/blob/1.0.1/docs/upgrade-checks.md).
Follow [Upgrade to a new image](https://github.com/BonzTM/BananaFederation/blob/1.0.1/docs/operations.md#upgrade-to-a-new-image).

From an older build or the previous bridge, read the [1.0.0 upgrade risks](https://github.com/BonzTM/BananaFederation/blob/1.0.1/docs/release-notes/RELEASE_NOTES_1.0.0.md#upgrade-risks) first.

## Changes

- The image uses the current `node:24-slim` base. It has fixed Debian packages for glibc, PAM, shadow, util-linux and zlib.
- The [compatibility record](https://github.com/BonzTM/BananaFederation/blob/1.0.1/docs/compatibility.md) adds Fluxer `2026.1222.183518` and `2026.1223.200053`. Both were verified with BananaFederation 1.0.0.

[Offline history repair](https://github.com/BonzTM/BananaFederation/blob/1.0.1/docs/offline-history-repair.md) still supports ID moves only on Fluxer `2026.1130.3209`.

## Get the image

**Warning.** Pin the image by digest. This stable release also moves `latest`, and a later release moves it again.

1. Open the successful [publishing run](https://github.com/BonzTM/BananaFederation/actions/workflows/image.yml) for release `1.0.1`.
2. Copy the image reference with its tag and digest from the run summary.
3. Set and pull the image.
   ~~~sh
   export BF_IMAGE='ghcr.io/bonztm/bananafederation:1.0.1@sha256:<digest>'
   docker pull "$BF_IMAGE"
   ~~~

## Roll back

From 1.0.1 to 1.0.0, set the saved 1.0.0 image reference and start the bridge again. The two releases use the same database schema.

## Verification

The [verification workflow](https://github.com/BonzTM/BananaFederation/actions/workflows/code-quality.yml) runs on the release commit. It covers the source and dashboard checks, the PostgreSQL integration and restore tests, and the offline image checks.

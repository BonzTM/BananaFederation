<p align="center">
  <img src="./dashboard/public/logo.svg" width="184" alt="">
</p>

# BananaFederation

**Connecting communities, one bunch at a time.**

BananaFederation lets a community talk across Discord and Fluxer while members move at their own pace. Start with one pair of private channels. Link more spaces, import history or archive messages only when the community is ready.

**Pre-release · 0.1.0 development.** Use fresh storage and dedicated test bots. No published image, automatic migration or compatibility with previous bridge installations is assumed. Never start two bridges on the same routes.

## What works in this source tree

| Capability | Boundary |
| --- | --- |
| [Relay](src/services/messageRelay) | Messages, edits, deletions, replies and media depend on platform access. [Rendering](src/relay-extras/fidelity) handles platform-specific fallbacks. |
| [Recovery](docs/design/relay-catch-up.md) | Bounded scans look for missed creates. Some changes require [manual review](docs/operations.md#read-only-copy-review). A clean queue cannot prove zero data loss. |
| [Dashboard](dashboard) | Sign in with either platform. Connect both accounts to create a link. Administrative statistics require the configured owner. |
| [Server synchronization](src/guild-sync) | Optional structure and thread synchronization. Check [authority and visibility](docs/operations.md#write-boundaries) before enabling writes. |
| [History](src/history) and [archive](src/archive) | Optional imports and a local Discord archive. Review [unconfirmed sends](docs/operations.md#unconfirmed-history-delivery) and [archive integrity](docs/operations.md#archive-integrity-check). |
| [Identity](src/identity) | Optional account linking, role synchronization and moderation. [Post ownership transfers](docs/design/native-authors.md) are disabled. |
| [Enhanced Fluxer access](docs/operations.md#enhanced-fluxer-access) | Optional scoped database procedures for self-hosted Fluxer. Historical timestamp repair requires a separate offline operation. |

## Verification

Use the Node version in [`.nvmrc`](.nvmrc) and pnpm 10.27.0. Native SQLite compilation can require Python, make and a C++ compiler. Start with a clean checkout. Keep runtime secrets outside version control.

~~~sh
corepack enable
pnpm install --frozen-lockfile
pnpm run verify
~~~

The [verification script](package.json) checks formatting, lint, types, unit tests, dashboard lint, dependency advisories, compiled output and product identifiers. [CI](.github/workflows/code-quality.yml) also checks the container, monitoring rules and recovery.

**Warning.** Integration tests drop named databases. Supply `BF_TEST_POSTGRES_URL` only for a disposable PostgreSQL 16 cluster. Run `pnpm run test:integration` and require zero skipped tests. See [the runbook](docs/operations.md#verification) and [synthetic restore](docs/operations.md#synthetic-archive-restore-rehearsal).

### Build an isolated candidate

From a clean checkout with Docker and jq installed, build an untagged local image. This checks the application without contacting either platform.

~~~sh
image=$(docker build --quiet --build-arg GIT_COMMIT="$(git rev-parse HEAD)" \
  --build-arg BUILD_DATE="$(git show -s --format=%cI HEAD)" \
  --build-arg APP_VERSION="$(jq -er .version package.json)" .)
bash test/rehearsal/image.sh "$image"
docker pull postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d
bash test/rehearsal/compose.sh "$image"
~~~

[Image checks](test/rehearsal/image.sh) use a temporary filesystem and no network. [Compose checks](test/rehearsal/compose.sh) use isolated internal networks, throwaway secrets and new volumes. They verify an empty install and restart. Neither starts the gateway clients. The Compose checks require Linux, Docker Compose, OpenSSL and GNU coreutils.

## Local development

**Warning.** Starting the bot with real credentials can send messages, create webhooks and update storage. Add-on dry-run does not silence the base relay. Read [the write boundaries](docs/operations.md#write-boundaries) first.

1. Register separate Discord and Fluxer test bots. Set their names to BananaFederation. Use the [project artwork](docs/brand/banana-federation-original.png). Enable Discord Message Content. Review [additional intents](src/addons/intents.ts) before enabling identity or reactions.
2. Configure [the environment](.env.example) privately. Supply both bot tokens and application IDs. Use the correct instance URLs for self-hosted Fluxer. Leave optional modules disabled initially.
3. Use a new PostgreSQL database. Configure `BF_DB_DIALECT=postgres` and `BF_DB_*` for its dedicated application role. Give it rights to create its own tables. Keep Fluxer database credentials separate. A local SQLite fixture can exercise the base relay only.
4. Choose an isolated configuration directory with write access for UID 1000 in Docker. The application applies migrations at startup. Keep one active writer.
5. For the optional dashboard, set `BF_ENABLE_WEB_DASHBOARD=true`, a random session secret, both OAuth client secrets and `BF_WEB_PUBLIC_URL`. Register `/api/auth/discord/callback` and `/api/auth/fluxer/callback` on that exact origin. Review `BF_WEB_TRUST_PROXY` against the actual proxy topology. Restrict the listener to trusted access.
6. Start only in an approved test space. For local source, use `pnpm start` and `pnpm --dir dashboard dev`. For a container, follow the [Compose notes](docs/installation.md).
7. Check [readiness](docs/operations.md#diagnostics). In Discord, use `!b link <fluxer-guild-id>`. Check the proposed server and confirm with `!b link confirm`. In the intended private channel, repeat with the Fluxer channel ID. The commands check Manage Server or Manage Webhooks as applicable.
8. Send one harmless message in each direction. Verify exactly one copy, an edit, a reply and a deletion. Check channel visibility and mentions on both platforms. Stop on a duplicate, unexplained gap or permission mismatch.

## Operations and privacy

[Operations](docs/operations.md) covers recovery, rollback, monitoring and verification. [Data handling](docs/privacy.md) explains retention limits, opt-outs and deletion. [Release notes](CHANGELOG.md) identify breaking changes. Contact the operator of your own installation for account or content requests.

## License and credits

[GNU GPL version 3](LICENSE). This software comes without warranty. See [provenance and acknowledgements](PROVENANCE.md) for source revisions, contributors, license notices and build information.

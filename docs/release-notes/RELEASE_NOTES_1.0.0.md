# 1.0.0 Release Notes - 2026-12-21

BananaFederation 1.0.0 is the first release.
BananaFederation is a self-hosted bridge between a Discord server and a Fluxer community.
The [changelog](https://github.com/BonzTM/BananaFederation/blob/1.0.0/CHANGELOG.md) lists every change.

## Before you install or upgrade

**Warning.** Startup can change the database and send missed messages. No command undoes migrations. Back up the installation and save the old image reference first.

- Run one bridge per installation. Test the image on an isolated copy before production.
- For the [dashboard](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/dashboard.md), set `BF_WEB_PUBLIC_URL` to the exact address in the browser: scheme, host and port. Otherwise the API refuses every change.
- PostgreSQL is required. `BF_DB_DIALECT=sqlite` stops startup.
- The published image targets Linux amd64.
- On self-hosted Fluxer, keep Fluxer on a release in the [compatibility list](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/compatibility.md). The newest verified Fluxer release is `2026.1219.53529`.
- [Offline history repair](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/offline-history-repair.md) supports ID moves only on Fluxer `2026.1130.3209`.

## Choose a procedure

| Current installation | Procedure |
|---|---|
| None | [Fresh installation](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/installation.md) |
| The previous bridge on PostgreSQL | The migration guide in [Get started](https://github.com/BonzTM/BananaFederation/blob/1.0.0/README.md#get-started) |
| The previous bridge on SQLite | [Moving from SQLite](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/installation.md#from-sqlite) |
| An `edge` or `sha-` build of BananaFederation | [Upgrade to a new image](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#upgrade-to-a-new-image) |

## Upgrade risks

The upgrade procedure asks for the [upgrade checks](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/upgrade-checks.md) when release notes flag a risk.
This release flags a risk for every row below that lists a migration or a new installer. Complete the checks on a restored copy first.

The Fluxer installer applies only to the [Fluxer database features](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#enhanced-fluxer-access).

| Current build | Base migrations | Add-on migrations | Fluxer installer |
|---|---|---|---|
| The previous bridge with relay ledger 00002 and add-on ledger 00016 | 00003, 00004, 00005 | 00017 to 00023 | Install version 3 |
| `sha-ef3d2d8` | 00005 | 00022, 00023 | Install version 3 over version 2 |
| `sha-0023280` | None | 00023 | No change |
| `sha-25d2ced` or later | None | None | No change |

**Warning.** Backups and long transactions can block the base 00004 index build and cleanup. Finish them before startup. On a timeout, follow [index recovery](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#message-link-index).

**Warning.** Add-on migrations can fail while chat continues. Keep older versions stopped. For add-on 00020, rehearse the lock wait and the validation scan on restored data.

**Warning.** For message ownership, start the new image before you install the new SQL. The previous image rejects the extended channel layout and pauses message transfers. Follow the [startup order](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#upgrade-or-roll-back-post-ownership).

**Warning.** Installer version 3 withdraws access that you do not request. Pass `-v message_ownership=on` and `-v webhook_rotation=on` on every run where you need them.

The [database changes](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/upgrade-checks.md#database-changes) table describes each migration.

## Highlights

### Relay

- Bulk message deletions are mirrored between Discord and Fluxer.
- Fluxer reconnects after a lost gateway connection when no health URL is set.
- Optional two-way typing indicators show the bridge bot typing. Set `BF_RELAY_TYPING=true`.
- `list` splits a large report into several messages.
- When an edit or delete fails, the log line names the source side, the change type and the error kind.

### Self-hosted Fluxer

- [Message ownership](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#enable-ownership) gives linked members their past and future copies, including original poster controls in forum and media posts.
- [Webhook token rotation](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#rotate-a-fluxer-webhook-token) replaces a credential offline for channel links and history imports.
- Name sync checks the installer version and the storage layout before it writes.
- The [compatibility record](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/compatibility.md) lists each verified Fluxer release. The image carries the list at `/app/deploy/fluxer-compatibility.json`.

### History import

- [History import results](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#history-import-results) close orphaned thread jobs, record recent skipped messages and announce completion once per distinct result.

### Linking and access

- Bridging two servers by chat command needs Manage Guild on both servers. `link <id>` gives a code. `link accept <code>` completes the bridge on the other server.
- Link and unlink confirmations are bound to the originating server, platform, command and author.
- An unlink request cannot reveal or delete the links or webhooks of another server.
- The dashboard hides link existence from unauthorized users.
- The dashboard API requires the configured browser origin for every change, including logout.
- Each dashboard login expires after eight hours. An HTTPS dashboard address requires a Secure cookie.
- The dashboard limits requests per client address.
- New all-in-one PostgreSQL installations use a restricted application role.

### Names and defaults

- The default database, metrics prefix, Fluxer schema and Compose project use `bananafederation`. The `BF_*` configuration prefix stays.
- Dashboard sessions use the `bananafederation.sid` cookie. Sign in again with dedicated OAuth clients.
- Existing installations keep their names during migration.

### Removed

- SQLite support.
- Hosted-service links and fallback reads of Git remote URLs.

## Get the image

**Warning.** Pin the image by digest. This stable release also moves `latest`, and a later release moves it again.

1. Open the successful [publishing run](https://github.com/BonzTM/BananaFederation/actions/workflows/image.yml) for release `1.0.0`.
2. Copy the image reference with its tag and digest from the run summary.
3. Set and pull the image.
   ~~~sh
   export BF_IMAGE='ghcr.io/bonztm/bananafederation:1.0.0@sha256:<digest>'
   docker pull "$BF_IMAGE"
   ~~~

## Roll back

Follow the [rollback procedure](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#upgrade-or-roll-back-post-ownership) to run the image used before this upgrade, such as an earlier `sha-` tag.
This rollback neither requires nor supports a data downgrade (migration `down`).

For data recovery, stop the candidate and isolate its storage. Preserve all receipts, newer activity and privacy decisions.
Follow [coordinated recovery](https://github.com/BonzTM/BananaFederation/blob/1.0.0/docs/operations.md#coordinated-backup-and-restore).

## Verification

The [verification workflow](https://github.com/BonzTM/BananaFederation/actions/workflows/code-quality.yml) runs three jobs on the release commit.

| Job | Checks |
|---|---|
| Source and dashboard | Formatting, lint, types, unit tests, dependency audit, both builds, product names and ShellCheck |
| PostgreSQL and restore | Integration tests with zero skips, the synthetic archive restore and the monitoring rule tests |
| Offline image checks | A local image build, the credential scan and the Compose rehearsal |

Since build `sha-a96e8e3`, this release changes the dashboard API, the log line for a failed edit or delete, documentation, the Fluxer compatibility record, its copy in the image and its checks.
The dashboard is off by default. The relay is the same except for that log line. The optional features, the dashboard front end and the SQL sources are the same.
The automated checks cover the dashboard login redirect and the callback without the real providers. The dashboard login has not been tested with real Discord and Fluxer accounts on this release. Test the login on your installation before you rely on the dashboard.
The compatibility record lists `sha-a96e8e3` as verified with Fluxer `2026.1219.53529`.

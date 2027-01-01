# Changelog

## Unreleased

### Added

- Fluxer `2026.1231.64307` is in the [Fluxer compatibility](docs/compatibility.md) record.

## 1.0.2 - 2026-12-31

Read the [release notes](docs/release-notes/RELEASE_NOTES_1.0.2.md) before you upgrade. This release has no migrations and no installer change.

### Added

- Fluxer `2026.1229.162338` is in the [Fluxer compatibility](docs/compatibility.md) record.

### Changed

- [Message ownership](docs/operations.md#enable-ownership) waits one minute before it transfers a new copy, instead of ten. A copy must also be in the archive first.
- The archive checks a channel or thread seconds after a new Discord message, instead of only every 30 minutes. A message deleted soon after posting can now be stored briefly before its removal.

### Security

- The gateway connections use `ws` 8.23.4, without GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525.

## 1.0.1 - 2026-12-30

Read the [release notes](docs/release-notes/RELEASE_NOTES_1.0.1.md) before you upgrade. This release has no migrations and no installer change.

### Added

- Fluxer `2026.1222.183518` is in the [Fluxer compatibility](docs/compatibility.md) record.
- Fluxer `2026.1223.200053` is in the [Fluxer compatibility](docs/compatibility.md) record.

### Security

- The image uses the current `node:24-slim` base, with fixed Debian packages for glibc, PAM, shadow, util-linux and zlib.
- Development tooling uses a `minimatch` release without GHSA-p9q2-3w37-w9wr. The image does not contain this package.

## 1.0.0 - 2026-12-22

This is the first release of BananaFederation. Read the [release notes](docs/release-notes/RELEASE_NOTES_1.0.0.md) before you install or upgrade.

Operators can review [upgrade and recovery steps](docs/operations.md#upgrade-to-a-new-image) before deploying this release.

### Added

- [Message ownership](docs/operations.md#enable-ownership) gives linked members past and future copies on self-hosted Fluxer, including original poster controls in forum and media posts. Migrations 00021 and 00022 track transfers. Preview respects opt-outs and the kill switch.
- Fluxer installer 3 provides name maintenance by default. Add `-v message_ownership=on` for both ownership functions and `-v webhook_rotation=on` for rotation. Omitting either option withdraws that access across all registered servers.
- [History import results](docs/operations.md#history-import-results) close orphaned thread jobs automatically, record recent skipped messages and announce completion once per distinct result. Migration 00023 stores skip details and notice keys.
- Bot invites request Embed Links and Attach Files alongside the other relay permissions. See [permissions by feature](docs/installation.md#permissions-by-feature).
- Offline [Fluxer webhook token rotation](docs/operations.md#rotate-a-fluxer-webhook-token) for channel links and history imports with recovery and optional HTTPS checks. Base migration 00005 stores pending credentials.
- A [Fluxer compatibility](docs/compatibility.md) record lists each verified Fluxer release. Images carry the list at `/app/deploy/fluxer-compatibility.json`.
- Optional two-way typing indicators in linked channels. Set `BF_RELAY_TYPING=true` to show the bridge bot typing.
- Name sync checks the Fluxer installer version and storage layout before writes. It retries automatically after a repair. Offline history repair uses the same layout check.
- A documented migration path from the previous bridge on PostgreSQL.
- Independent BananaFederation repository, source provenance, branding and check-only CI.
- Offline image checks for the dashboard, session cookie, OAuth redirects, startup migrations and probes.
- A disposable PostgreSQL installation and restart check with separate administrative and bridge credentials.
- Bulk message deletions are mirrored between Discord and Fluxer through the same path as single deletes.
- A workflow publishes checked Linux amd64 container images to the GitHub Container Registry. A push to `main` publishes `edge` and a commit tag. A release publishes its version.
- An index on message links by channel link. An interrupted build is repaired at the next start.

### Changed

- When an edit or delete fails, the relay logs the source side, change type and error kind.
- The runtime image includes the matching Fluxer installer, schema migration and compatibility list in `/app/deploy/`. The image rehearsal checks these files against the source.
- `BF_DB_DIALECT` now defaults to PostgreSQL, and `sqlite` stops startup.
- Start the independent version series at 1.0.0.
- Use `bananafederation` for the default database, metrics prefix, application schema in the optional Fluxer integration and Compose project names. Use `bananafederation_user` for the application database and `bananafederation_bridge` for enhanced Fluxer access. Keep the `BF_*` configuration prefix.
- Use `bananafederation.sid` for dashboard sessions. Sign in again with dedicated OAuth clients. Fresh installs use dedicated registrations and storage. Existing installations keep their names during [migration](README.md#get-started).
- Keep inherited bans outside automated unban handling. Require an exact match with the new ban reason. A reason alone cannot prove authorship if a moderator copies it.
- The dashboard waits for its session store. The branded login and account controls fit smaller screens.
- Bridging two servers by chat command needs both sides. `link <id>` gives a code. Someone with Manage Guild in the other server runs `link accept <code>` there. `link confirm` is for channels only.
- `list` splits a large report into several messages that fit the platform embed limits.
- Fluxer ignores bridge commands from bots and in direct messages, as Discord does. Account linking by direct message is unchanged.

### Removed

- SQLite support. PostgreSQL is required. The migration guide explains how to start fresh if the previous bridge used SQLite.
- Hosted-service links and fallback reads of Git remote URLs.

### Fixed

- The [installation guide](docs/installation.md) now says where to get the Compose files, which user must read each password file and how to recover from a failed first start.
- [Offline history repair](docs/offline-history-repair.md) now refuses ID moves when it finds newer Fluxer records it cannot move. Previews warn and search bucket maintenance remains available.
- Corrected the [monitoring guide](docs/operations.md#metrics). With add-ons enabled, history and archive counts can include stored records for a disabled feature.
- Apply the same availability checks, rollback and database-first unlink order to dashboard actions and chat commands.
- Return the required-fields response for missing or non-object link requests.
- Check both channels before creating webhooks. If linking or autolinking fails, try to remove only the webhooks created for that pair.
- Stop guild unlink if channel listing fails. Remove all guild link rows in one transaction. Clean up webhooks only after guild or channel removal succeeds.
- Reconnect Fluxer after a lost gateway connection when no health URL is set. An API outage alone does not restart a healthy connection. Recovery cancels a pending reconnect, and nothing reconnects during shutdown.
- Reply with an error when a statistics query fails. Send an empty owner lookup by direct message.
- Stop a link-cache read that overlaps a removal from restoring the removed entry. Clear cached message links when their channel link is removed.
- Apply base database migrations when the bridge runs from source, with the same ledger names as the compiled build.
- Keep a member's settings override when the offline history tool moves a thread. A real run skips a thread it cannot process, continues, and exits non-zero. It checks which database committed before it reverses a half-finished move.

### Security

- Require the configured browser origin for dashboard API changes, including logout.
- Expire each platform login after eight hours and require Secure cookies for HTTPS dashboard URLs.
- Limit dashboard requests per client IP to 20 OAuth login and callback requests combined and 240 other API requests per minute.
- Hide link existence from unauthorized dashboard users. Restrict the owner check to the stats route.
- Validate invite guild IDs and keep internal link errors out of dashboard responses.
- Prevent cross-server unlink requests from revealing or deleting another server’s links or webhooks.
- Bind link and unlink confirmations to the originating server, platform, command and author.
- Hide the names of servers that belong to another bridge during link previews.
- Use a restricted application role for new all-in-one PostgreSQL installations. Keep the bootstrap password outside the application container.
- Build an image from selected inputs. Scan for credential files and token-shaped values before use.
- Require Manage Guild on both servers before a chat command can bridge them.

### Rollback

Follow the [rollback procedure](docs/operations.md#upgrade-or-roll-back-post-ownership) to run the image used before this upgrade, such as an earlier `sha-` tag. This rollback neither requires nor supports a data downgrade (migration `down`).

For data recovery, stop the candidate and isolate its storage. Preserve all receipts, newer activity and privacy decisions. Follow [coordinated recovery](docs/operations.md#coordinated-backup-and-restore).

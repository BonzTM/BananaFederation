# Changelog

## Unreleased

### Added

- Message ownership now restores the OP label and owner controls for linked starters of Fluxer forum and media posts. Module migration 00022 tracks post transfers. Re-run installer 3 with `-v message_ownership=on` and [check bot permissions](docs/operations.md#enable-ownership).
- Offline [Fluxer webhook token rotation](docs/operations.md#rotate-a-fluxer-webhook-token) for channel links and history imports with recovery and optional HTTPS checks. Installer 3 requires explicit opt-in. Base migration 00005 stores pending credentials.
- Optional two-way typing indicators in linked channels. Set `BF_RELAY_TYPING=true` to show the bridge bot typing.
- Name sync checks the Fluxer installer version and storage layout before writes. It retries automatically after a repair. Offline history repair uses the same layout check.
- A documented migration path from the previous bridge on PostgreSQL.
- Independent BananaFederation repository, source provenance, branding and check-only CI.
- Offline image checks for the dashboard, session cookie, OAuth redirects, startup migrations and probes.
- A disposable PostgreSQL installation and restart check with separate administrative and bridge credentials.
- Bulk message deletions are mirrored between Discord and Fluxer through the same path as single deletes.
- A workflow publishes checked Linux amd64 container images to the GitHub Container Registry. A push to `main` publishes `edge` and a commit tag. A release publishes its version.
- An index on message links by channel link. An interrupted build is repaired at the next start.
- Optional message ownership on self-hosted Fluxer. After a member links their accounts, the copies the bridge posted for them become their own messages, and new copies follow. Set `BF_ADDON_MESSAGE_OWNERSHIP=true`. It previews in dry-run mode, honours opt-outs and the kill switch, and keeps a ledger.
- Fluxer installer version 2, with one scoped function for message ownership. Name sync keeps working with version 1.

### Changed

- The runtime image includes the matching Fluxer installer and schema migration in `/app/deploy/`. The image rehearsal checks both files against the source.
- `BF_DB_DIALECT` now defaults to PostgreSQL, and `sqlite` stops startup.
- Start the independent version series at 0.1.0. There is no published release yet.
- Use `bananafederation` for the default database, metrics prefix, application schema in the optional Fluxer integration and Compose project names. Use `bananafederation_user` for the application database and `bananafederation_bridge` for enhanced Fluxer access. Keep the `BF_*` configuration prefix.
- Use `bananafederation.sid` for dashboard sessions. Sign in again with dedicated OAuth clients. Use new bot registrations, webhooks and volumes.
- Keep inherited bans outside automated unban handling. Require an exact match with the new ban reason. A reason alone cannot prove authorship if a moderator copies it.
- The dashboard waits for its session store. The branded login and account controls fit smaller screens.
- Bridging two servers by chat command needs both sides. `link <id>` gives a code. Someone with Manage Guild in the other server runs `link accept <code>` there. `link confirm` is for channels only.
- `list` splits a large report into several messages that fit the platform embed limits.
- Fluxer ignores bridge commands from bots and in direct messages, as Discord does. Account linking by direct message is unchanged.

### Removed

- SQLite support. PostgreSQL is required. The migration guide explains how to start fresh if the previous bridge used SQLite.
- Hosted-service links and fallback reads of Git remote URLs.

### Fixed

- Apply the same availability checks, rollback and database-first unlink order to dashboard actions and chat commands.
- Return the required-fields response for missing or non-object link requests.
- Check both channels before creating webhooks. If linking or autolinking fails, try to remove only the webhooks created for that pair.
- Stop guild unlink if channel listing fails. Remove all guild link rows in one transaction. Clean up webhooks only after guild or channel removal succeeds.
- Reconnect Fluxer after a lost gateway connection when no health push URL is set. An API outage alone does not restart a healthy connection. Recovery cancels a pending reconnect, and nothing reconnects during shutdown.
- Reply with an error when a statistics query fails. Send an empty owner lookup by direct message.
- Stop a link-cache read that overlaps a removal from restoring the removed entry. Clear cached message links when their channel link is removed.
- Apply base database migrations when the bridge runs from source, with the same ledger names as the compiled build.
- Keep a member's settings override when the offline history tool moves a thread. A real run skips a thread it cannot process, continues, and exits non-zero. It checks which database committed before it reverses a half-finished move.

### Security

- Require `-v message_ownership=on` to grant message ownership. Running `deploy/fluxer-bridge.sql` without it removes both ownership functions for all registered guilds. Webhook token rotation requires a separate option, `-v webhook_rotation=on`.
- Hide link existence from unauthorized dashboard users. Restrict the owner check to the stats route.
- Validate invite guild IDs and keep internal link errors out of dashboard responses.
- Prevent cross-server unlink requests from revealing or deleting another server’s links or webhooks.
- Bind link and unlink confirmations to the originating server, platform, command and author.
- Hide the names of servers that belong to another bridge during link previews.
- Use a restricted application role for new all-in-one PostgreSQL installations. Keep the bootstrap password outside the application container.
- Build an image from selected inputs. Scan for credential files and token-shaped values before use.
- Require Manage Guild on both servers before a chat command can bridge them.

### Rollback

Follow the [rollback procedure](docs/operations.md#upgrade-or-roll-back-post-ownership) to run the previous image. This rollback neither requires nor supports a data downgrade (migration `down`).

For data recovery, stop the candidate and isolate its storage. Preserve all receipts, newer activity and privacy decisions. Follow [coordinated recovery](docs/operations.md#coordinated-backup-and-restore).

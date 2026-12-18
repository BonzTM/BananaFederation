# Changelog

## Unreleased

### Added

- Optional two-way typing indicators in linked channels. Set `BF_RELAY_TYPING=true` to show the bridge bot typing.
- Name sync checks the Fluxer installer version and storage layout before writes. It retries automatically after a repair. Offline history repair uses the same layout check.
- A documented migration path from the previous bridge on PostgreSQL.
- Independent BananaFederation repository, source provenance, branding and check-only CI.
- Offline image checks for the dashboard, session cookie, OAuth redirects, startup migrations and probes.
- A disposable PostgreSQL installation and restart check with separate administrative and bridge credentials.

### Changed

- `BF_DB_DIALECT` now defaults to PostgreSQL, and `sqlite` stops startup.
- Start the independent version series at 0.1.0. There is no published release yet.
- Use `bananafederation` for the default database, metrics prefix, application schema in the optional Fluxer integration and Compose project names. Use `bananafederation_user` for the application database and `bananafederation_bridge` for enhanced Fluxer access. Keep the `BF_*` configuration prefix.
- Use `bananafederation.sid` for dashboard sessions. Sign in again with dedicated OAuth clients. Use new bot registrations, webhooks and volumes.
- Keep inherited bans outside automated unban handling. Require an exact match with the new ban reason. A reason alone cannot prove authorship if a moderator copies it.
- The dashboard waits for its session store. The branded login and account controls fit smaller screens.

### Removed

- SQLite support. PostgreSQL is required. The migration guide explains how to start fresh if the previous bridge used SQLite.
- Automatic container publishing, hosted-service links and fallback reads of Git remote URLs.

### Fixed

- Apply the same availability checks, rollback and database-first unlink order to dashboard actions and chat commands.
- Return the required-fields response for missing or non-object link requests.
- Check both channels before creating webhooks. If linking or autolinking fails, try to remove only the webhooks created for that pair.
- Stop guild unlink if channel listing fails. Remove all guild link rows in one transaction. Clean up webhooks only after guild or channel removal succeeds.

### Security

- Hide link existence from unauthorized dashboard users. Restrict the owner check to the stats route.
- Validate invite guild IDs and keep internal link errors out of dashboard responses.
- Prevent cross-server unlink requests from revealing or deleting another server’s links or webhooks.
- Bind link and unlink confirmations to the originating server, platform, command and author.
- Hide the names of servers that belong to another bridge during link previews.
- Use a restricted application role for new all-in-one PostgreSQL installations. Keep the bootstrap password outside the application container.
- Build an image from selected inputs. Scan for credential files and token-shaped values before use.

### Rollback

Stop the candidate and isolate its storage. Preserve all receipts, newer activity and privacy decisions. Follow [coordinated recovery](docs/operations.md#coordinated-backup-and-restore). No earlier BananaFederation image or data downgrade is available.

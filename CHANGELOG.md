# Changelog

## Unreleased

### Added

- Independent BananaFederation repository, source provenance, branding and check-only CI.
- Offline image checks for the dashboard, session cookie, OAuth redirects, startup migrations and probes.
- A disposable PostgreSQL installation and restart check with separate administrative and bridge credentials.

### Changed

- Start the independent version series at 0.1.0. There is no published release yet.
- Use `bananafederation` for the default database, metrics prefix, application schema in the optional Fluxer integration and Compose project names. Use `bananafederation_user` for the application database and `bananafederation_bridge` for enhanced Fluxer access. Keep the `BF_*` configuration prefix.
- Use `bananafederation.sid` for dashboard sessions and `bananafederation.sqlite` for local base-only fixtures. Sign in again with dedicated OAuth clients. Use new bot registrations, webhooks and volumes.
- Keep inherited bans outside automated unban handling. Require an exact match with the new ban reason. A reason alone cannot prove authorship if a moderator copies it.
- The dashboard waits for its session store. The branded login and account controls fit smaller screens.

### Removed

- Automatic container publishing, hosted-service links and fallback reads of Git remote URLs.
- In-place upgrades from other bridges. There is no legacy alias or data import path.

### Security

- Use a restricted application role for new all-in-one PostgreSQL installations. Keep the bootstrap password outside the application container.
- Build an image from selected inputs. Scan for credential files and token-shaped values before use.

### Rollback

Stop the candidate and isolate its storage. Preserve all receipts, newer activity and privacy decisions. Follow [coordinated recovery](docs/operations.md#coordinated-backup-and-restore). No earlier BananaFederation image or data downgrade is available.

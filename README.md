# Bifröst · Discord ↔ Fluxer

This is [BonzTM’s self-hosted fork](https://github.com/BonzTM/bifrost) of [KartoffelChipss/bifrost](https://github.com/KartoffelChipss/bifrost). It lets a community talk across platforms and transfer history in stages. The upstream hosted service has its own support and release policies.

**Existing operators** should read the [upgrade and recovery runbook](docs/operations.md) before changing an image or enabling a writer. This branch changes database migrations, queue behavior, container permissions and the optional Fluxer SQL contract.

## Capabilities

| Feature | Requirement and boundary |
| --- | --- |
| Linked chat | Discord and Fluxer bots, channel links and webhooks. Messages, replies, emoji, attachments, stickers, embeds, polls and join notices have platform-specific fallbacks. See [relay services](src/services/messageRelay) and [rendering](src/relay-extras/fidelity). |
| Recovery | [Bounded directional channel scans](docs/design/relay-catch-up.md) run by default. Guild sync also checks active threads at startup. Both look for missed creates. Relay edits and deletes depend on events. [Review recorded copies](docs/operations.md#read-only-copy-review) or [scan Fluxer for unrecorded posts](docs/operations.md#destination-scan) separately. |
| Administration | [Bot commands](src/commands), optional [OAuth dashboard](src/web) and [metrics](src/services/MetricsService.ts). Use a private listener or protected reverse proxy. |
| Structure and threads | [Guild sync](src/guild-sync) plans Discord-led structure changes. [Thread settings](docs/design/two-way-thread-settings.md) have a separate conflict policy. Reactions mirror presence per emoji through the bot. |
| History | [Import](src/history) from Discord inline or in archive threads. Ordinary copies have send-time IDs. [Unconfirmed sends stop the import](docs/operations.md#unconfirmed-history-delivery). [Review saved outcomes](docs/operations.md#resolving-a-held-history-import) before retrying. Respect opt-outs and exclusions. |
| Identity | [Account linking](src/identity), eligible roles, nicknames and scoped moderation. Requires the Discord Server Members intent. |
| Archive | [Local Discord archive](src/archive) with PostgreSQL metadata and a persistent, content-addressed file volume. Treat both as sensitive. [Recheck selected histories](docs/operations.md#historical-archive-reconciliation) or [verify a restored archive](docs/operations.md#archive-integrity-check) before use. |
| Enhanced self-hosted Fluxer | [Name and search maintenance](src/name-sync) requires scoped database procedures. [Chronology repair](docs/design/history-rewrite.md) is an offline maintenance operation. Real-user authorship transfer is outside the supported feature set. |

See [readiness and alert examples](docs/operations.md#diagnostics) and the [synthetic archive restore rehearsal](docs/operations.md#synthetic-archive-restore-rehearsal).

## Local development

Use Node 24 and the pinned pnpm version in [package.json](package.json). SQLite supports the base bridge. PostgreSQL is required for the add-ons. Configure [environment variables](.env.example) privately. Keep runtime secrets outside the checkout. The [Dockerfile](Dockerfile) builds the dashboard and the bridge together.

~~~sh
corepack pnpm install --frozen-lockfile
corepack pnpm run typecheck:test
corepack pnpm run lint
corepack pnpm run format:check
corepack pnpm test
corepack pnpm run build
corepack pnpm --dir dashboard lint
corepack pnpm --dir dashboard build
~~~

`corepack pnpm test` includes [import boundary checks](test/addons/boundaries.test.ts) for dashboard contracts, offline repair, Fluxer database access and connection creation.

**Warning.** Integration tests drop and recreate named databases. Run them only in an isolated PostgreSQL cluster. See [verification](docs/operations.md#verification). A normal bot startup connects to real services when given working credentials.

## License

The repository contains the [GNU General Public License version 3](LICENSE). Preserve upstream credits and notices. The inherited [package metadata](package.json) says “ISC”. Resolve the discrepancy before independent publication.

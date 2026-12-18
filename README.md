<p align="center">
  <img src="./dashboard/public/logo.svg" width="184" alt="">
</p>

# BananaFederation

**Connecting communities, one bunch at a time.**

BananaFederation is a self-hosted bridge for communities that want to stay together across Discord and [Fluxer](https://github.com/fluxerapp/fluxer), an open-source chat platform you can host yourself.
Members can talk from either side and move at their own pace.
You can start with one pair of channels, then bring over your Discord server structure and conversation history.

[Get started](#get-started) · [Move from Bifröst](docs/migrating-from-bifrost.md) · [Development](#development)

## What it does

- Relay messages both ways, including replies, attachments, edits, single deletes and bulk deletes.
- Optionally relay typing indicators both ways. They show the bridge bot’s name instead of the person’s name.
- Catch up on missed messages in linked channels after downtime, going back 24 hours by default.
- Check bridge health at `/livez` and `/readyz` and collect Prometheus metrics at `/metrics`.

**Optional features**

- Mirror pins and reactions with server sync. The bot reacts once per emoji.
- Bridge threads and forum posts in both directions with server sync.
- Sync categories, channels, roles, supported permissions, emoji and stickers from Discord to Fluxer. Preview changes in dry-run mode or apply them.
- Import older Discord messages into Fluxer channels, threads and forum posts.
- Keep a local archive of Discord messages, their authors’ profiles and attached files.
- Let members link accounts to sync Discord nicknames, mapped roles, bans and timeouts to Fluxer.
- Manage server and channel links from a web dashboard.
- On self-hosted Fluxer, use database access to keep Discord display names current on bridged messages.
- [Review history imports](docs/operations.md#history-import-results), including recent skips and jobs closed after thread deletion.
- [Rotate a Fluxer webhook token](docs/operations.md#rotate-a-fluxer-webhook-token) offline for channel links or history imports without changing the webhook ID.
- Optionally [give linked members ownership](docs/operations.md#message-ownership) of past and future Discord copies on self-hosted Fluxer. This requires the installer option `-v message_ownership=on` and the bridge switch. Share [what members should know](docs/operations.md#what-members-should-know) before enabling transfers.
- On self-hosted Fluxer, use the offline database tool to restore original Discord timestamps on imported messages. [Thread moves](docs/design/history-rewrite.md#threads---threads) preserve user overrides and report skipped threads.

## Get started

BananaFederation [0.1.0](package.json) is a pre-release.
For a first install, you’ll need Docker with Compose, a Discord server and a Fluxer community that you administer,
and a dedicated bot for each. Enable Message Content for the Discord bot.
PostgreSQL is required. The [all-in-one setup](docker-compose-aio.yml) includes PostgreSQL 16.

On Linux amd64, [pull a pinned image from GHCR](docs/installation.md#container-images) or [build a local image](#build-an-isolated-candidate) from the [Dockerfile](Dockerfile).
Follow the [installation guide](docs/installation.md) to configure the bots and start the bridge.
Then [link two private channels](docs/installation.md#start-and-link) and send a message each way.

Already running Bifröst? Start with the [migration guide](docs/migrating-from-bifrost.md).

## Documentation

- [Installation](docs/installation.md) covers Compose options, credentials and storage.
- [Configuration](.env.example) lists environment variables and their defaults.
- [Operations](docs/operations.md) covers monitoring, backups, recovery and rollback.
- [Architecture](docs/architecture.md) traces message delivery and shows where to change the bridge.
- [Privacy](docs/privacy.md) explains what the bridge stores and how opt-outs and deletions work.
- [Relay catch-up](docs/design/relay-catch-up.md) explains which messages the bridge can recover.

## Development

The TypeScript bridge lives in [src/](src/). The [dashboard/](dashboard/) directory contains the React app.
The bridge serves its API from [src/modules/web/](src/modules/web/). Find tests in [test/](test/) and deployment SQL in [deploy/](deploy/).

### Verification

Use [Node.js 24.18.0](.nvmrc) and [pnpm 10.27.0](package.json).
From the repository root, install dependencies and run the checks.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run verify
```

`verify` checks formatting, lint and types, runs unit tests, audits dependencies,
builds the bridge and dashboard, and checks product names.
Use `pnpm test` for unit, wiring and architecture tests or `pnpm run build` to compile the bridge.

**Warning** — Integration tests drop databases. Use a disposable PostgreSQL 16 instance.
The [installer tests](docs/architecture.md#testing) require the PostgreSQL client (`psql`) on PATH.
Set `BF_TEST_POSTGRES_URL` for `pnpm run test:integration` and check that no tests were skipped.

### Build an isolated candidate

With Docker Compose, Git, OpenSSL and jq installed, run these commands from a clean checkout.
The [image check](test/rehearsal/image.sh) uses disposable PostgreSQL on internal networks without live bot credentials.

```sh
image=$(docker build --quiet --build-arg GIT_COMMIT="$(git rev-parse HEAD)" \
  --build-arg BUILD_DATE="$(git show -s --format=%cI HEAD)" \
  --build-arg APP_VERSION="$(jq -er .version package.json)" .)
docker pull postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d
bash test/rehearsal/image.sh "$image"
```

Use the resulting image ID (`$image`) as `BF_IMAGE` in the [installation guide](docs/installation.md).

### Local development

For a source checkout, configure a private `.env` using the [example](.env.example).
Run `docker compose -f docker-compose-dev.yml up` to build the bridge and start a private PostgreSQL service with development credentials.
To run without Compose, configure a fresh PostgreSQL database in `.env`. Run `pnpm start` for the bridge.
Use `task dev:bot` for hot reload. Both commands apply pending base migrations on startup.
For the optional dashboard, run `pnpm --dir dashboard dev` in another terminal.

The relay sends real messages even when server sync is in dry-run mode.
Use private test channels with matching access on both sides. The default command prefix is `!b` followed by a space.

Either platform can start the request. Each administrator needs Manage Guild on their own server. A restart cancels pending requests.

1. In Discord, run `!b link <fluxer-guild-id>`.
2. Verify the target and share the code with its administrator. Within 10 minutes, that administrator runs `!b link accept <code>` in the target Fluxer community.
3. In the private Discord channel, run `!b link <fluxer-channel-id>`.
4. Check the proposed channel before running `!b link confirm`.
5. Send a message from each side and check that each arrives once.

Only the accepting server receives the success reply. The requesting server gets no automatic notice. Run `!b list` there to check the new bridge. Before the first channel pair, it reports “No channel links found for this server.”

## Standing on Bifröst’s shoulders

BananaFederation began as a fork of [Bifröst](https://github.com/KartoffelChipss/bifrost).
Thank you to KartoffelChips, 4g0tt3n Sou1, Jan Straßburger and everyone who has contributed to Bifröst.
The relay, linking commands, webhook delivery and dashboard all build on your work.

We took our own path as the project grew beyond chat. We wanted communities to bring their server structure, history and member identities with them and keep a local archive.
The rainbow stripes in our [logo](docs/brand/banana-federation-original.png) are a nod to Bifröst, the rainbow bridge of Norse mythology.

## License

Like Bifröst, BananaFederation is licensed under the [GNU GPL version 3](LICENSE). BananaFederation uses `GPL-3.0-only`.
See [PROVENANCE.md](PROVENANCE.md) for the project history, contributors and notices.

BananaFederation is independent and has no affiliation with the Bifröst project or its hosted service.

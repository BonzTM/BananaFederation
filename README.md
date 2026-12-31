<p align="center">
  <img src="./dashboard/public/logo.svg" width="184" alt="">
</p>

# BananaFederation

BananaFederation is a self-hosted bridge between a Discord server and a [Fluxer](https://github.com/fluxerapp/fluxer) community.
Fluxer is a free, self-hostable, open source chat app for friends, groups and communities.
Linked channels carry messages, replies, files, edits and deletions in both directions.

Communities can use both platforms or move to Fluxer gradually.
[Optional features](#optional-features) can copy Discord channels, roles and emoji to Fluxer, import older conversations and give linked members ownership of their messages on self-hosted Fluxer.
Server owners run it with Docker and PostgreSQL.

[Get started](#get-started) · [Move from Bifröst](docs/migrating-from-bifrost.md) · [Development](CONTRIBUTING.md)

> [!NOTE]
> BananaFederation [began as a fork](PROVENANCE.md) of [Bifröst](https://github.com/KartoffelChipss/bifrost), a Discord–Fluxer bridge — thanks to [KartoffelChips and all contributors](#credits).
> It inherited channel-linking chat commands with a configurable prefix, the web dashboard and Docker Compose setup.
> The inherited webhook relay posts messages under the sender’s name, including replies, files, custom emoji, stickers, embeds, join messages and polls.
> The relay mirrors edits and deletions both ways.
> It adds server sync, threads and forums, history import, a local archive, account linking, and name sync and message ownership for self-hosted Fluxer.

## What it does

An admin [links a Discord channel to Fluxer](docs/commands.md#link-a-channel-pair) with `!b link <other-channel-id>`, then runs `!b link confirm`.
A webhook posts each chat message under the sender’s username with their avatar when available.
The relay carries replies, files, stickers, embeds and join messages, and matches custom emoji by name across servers.
A Discord poll appears on Fluxer as text and can only be voted on in Discord.
The relay mirrors edits and both single and bulk deletions.
[Catch-up](docs/design/relay-catch-up.md) can recover missed messages after downtime.

## Optional features

In this guide, a server means a Discord server or a Fluxer community.
Start with the base relay. Each feature below is optional. Enable one at a time so you can check what changes.

| Feature | What it does | What to check first |
|---|---|---|
| [Typing](docs/configuration.md#typing) | The bot shows when someone types on the other side. | People see the bot’s name. |
| [Server sync](docs/commands.md#server-sync) | The bridge copies Discord channels, roles, permissions, emoji and stickers to Fluxer. | Preview the changes to avoid giving people unintended access. |
| [Threads and forums](docs/design/two-way-thread-settings.md) | Server sync also copies posts, replies, pins and reactions. | Messages can cross even during a preview. Changes to Fluxer posts can reach Discord. |
| [History import](docs/operations.md#history-import-results) | The bridge brings older Discord conversations into the channels that server sync creates. | Check who will see those conversations on Fluxer. |
| [Archive](docs/privacy.md) | The bridge saves Discord messages and files locally. | Provide private storage for personal data. |
| [Account linking](docs/members.md) | Members can link accounts so their nicknames and roles follow them to Fluxer. | Bans and timeouts can follow them too. |
| [Dashboard](docs/dashboard.md) | Admins can link servers and channels in a browser. | Set up login on both platforms and restrict access over HTTPS. |
| [Name sync](docs/installation.md#name-sync) | The bridge updates names on older messages when members change their Discord names. | This requires server sync and access to your own Fluxer database. Enable the archive to include live messages and threads. |
| [Message ownership](docs/operations.md#message-ownership) | Linked members can edit and delete their Discord messages on Fluxer. | This requires name sync and account linking. Anyone controlling the bridge host could post as a member. |
| [AFK mover](docs/operations.md#afk-mover) | The bot moves muted, idle members on Fluxer to an AFK voice channel. People who stream or watch a stream stay. | The bot needs Move Members. Check the dry run first. |
| [Token rotation](docs/operations.md#rotate-a-fluxer-webhook-token) | Replace a leaked credential without losing control of earlier messages. | Stop the bridge while you update your Fluxer database. |
| [History repair](docs/operations.md#offline-history-repair) | Restore the original dates of imported Discord messages. | Back up both databases before rewriting data as the Fluxer database owner. |

## Get started

The current release is [1.0.1](docs/release-notes/RELEASE_NOTES_1.0.1.md).
For a first install, you’ll need Docker with Compose, a Discord server and a Fluxer community that you administer,
and a dedicated bot for each. Enable Message Content for the Discord bot.
PostgreSQL is required. The [all-in-one setup](docker-compose-aio.yml) includes PostgreSQL 16.

On Linux amd64, [pull a pinned image from GHCR](docs/installation.md#container-images) or [build a local image](CONTRIBUTING.md#build-an-isolated-candidate) from the [Dockerfile](Dockerfile).
Follow the [installation guide](docs/installation.md) to configure the bots and start the bridge.
Then [link two private channels](docs/installation.md#link-servers-and-channels) and send a message each way.

For self-hosted Fluxer, the newest verified Fluxer release is `2026.1229.162338`.
Check [Fluxer compatibility](docs/compatibility.md) before you upgrade Fluxer.

Already running Bifröst? Start with the [migration guide](docs/migrating-from-bifrost.md).

## Documentation

- [Configuration](docs/configuration.md) lists settings and defaults.
- [Commands](docs/commands.md) covers administration.
- [Member guide](docs/members.md) explains account linking and deletion.
- [Operations](docs/operations.md) covers monitoring, backups, recovery and rollback.
- [Fluxer compatibility](docs/compatibility.md) lists the Fluxer releases this bridge was verified with.
- [Architecture](docs/architecture.md) traces message delivery and shows where to change the bridge.
- [Privacy](docs/privacy.md) explains what the bridge stores and how opt-outs and deletions work.

## Development

See [Contributing](CONTRIBUTING.md) for setup and checks.
Read the [architecture](docs/architecture.md) before changing the bridge.

### Verification

See [verification](CONTRIBUTING.md#verification).

### Build an isolated candidate

See [image checks](CONTRIBUTING.md#build-an-isolated-candidate).

### Local development

See [local development](CONTRIBUTING.md#local-development).

<a id="credits"></a>
## Standing on Bifröst’s shoulders

BananaFederation began as a fork of [Bifröst](https://github.com/KartoffelChipss/bifrost).
Thank you to KartoffelChips, 4g0tt3n Sou1, Jan Straßburger and everyone who has contributed to Bifröst.
The relay, linking commands, webhook delivery and dashboard all build on your work.

The rainbow stripes in the [logo](docs/brand/banana-federation-original.png) are a nod to Bifröst, the rainbow bridge of Norse mythology.

## License

Like Bifröst, BananaFederation is licensed under the [GNU GPL version 3](LICENSE). BananaFederation uses `GPL-3.0-only`.
See [PROVENANCE.md](PROVENANCE.md) for the project history, contributors and notices.

BananaFederation is independent and has no affiliation with the Bifröst project or its hosted service.

# Chat commands

Server admins can manage links from either platform. Members use [direct messages](members.md#dm-commands) instead.

## Who can run what

| Action | Required access on the issuing server |
|---|---|
| Link or unlink servers | Manage Server (Manage Guild) |
| Channel pairs, autolink, local list, stats and help | Manage Webhooks |
| Sync on Discord | Server owner or `BF_DISCORD_OWNER_ID` |
| Thread reset on Discord | Only `BF_ADDONS_RESET_USER_ID` |
| Private reports | Configured owner on that platform |

## Find a server or channel ID

On Discord, enable Developer Mode under Settings → Advanced. Right-click the server or channel and choose Copy Server ID or Copy Channel ID. For existing Fluxer links, run `!b list`. For an unlinked Fluxer server or channel, ask its admin for the numeric ID or [use the dashboard](dashboard.md).

## Link two servers

Commands start with the prefix `!b ` (set `BF_COMMAND_PREFIX` to change it). Run them in a server channel from a person's account. The bridge ignores commands from bots and prefixed commands sent by DM.

You need Manage Server (Manage Guild) in your server. The admin who accepts needs Manage Server in theirs.

1. In your server, run `!b link <other-server-id>`. The bot replies with an eight-character code.
2. Confirm with the other server's admin that the request comes from you.
3. Give them the code.
4. Within 10 minutes, they run `!b link accept <code>` in their server.

Only the accepting server gets a success reply. To check from your side, run `!b list`. Until you link a channel pair, it says "No channel links found for this server."

At most 64 requests can wait across both platforms. At capacity the oldest expires first. Malformed codes show usage without counting as attempts.

- Codes ignore upper and lower case and surrounding spaces.
- Another request from your server replaces your previous code.
- One server can have at most three open requests aimed at it. A fourth replaces the oldest.
- After five wrong codes in one server, that server must wait until 10 minutes have passed since the first wrong code. Every failed code gets the same error, so the error does not reveal why.
- A bridge restart cancels all open requests. Request another code.
- If requests keep expiring, link the servers in the [dashboard](dashboard.md) instead.

## Link a channel pair

**Warning.** A confirmed channel pair starts relaying real messages at once. Use channels with the same audience on both sides.

You need Manage Webhooks.

Each preview replaces your earlier preview for that command on the same server and platform.

1. In the channel you want to bridge, run `!b link <other-channel-id>`.
2. Check the channel the bot proposes.
3. Within five minutes, run `!b link confirm` from the same account on the same server and platform.

## Remove a bridge or channel pair

**Warning.** A server ID removes every channel pair on the bridge. Check the remote ID carefully.

1. Run `!b list`.
2. Run `!b unlink <other-server-id>` or `!b unlink <other-channel-id>`.
3. Check the preview.
4. Within five minutes, run `!b unlink confirm` from the same account and server.

## List and stats

| Command | Result |
|---|---|
| `!b list` | The bot lists this server’s channel pairs in up to ten messages. It warns you if it leaves any out. Each message holds up to 10 embeds (formatted cards) with 6,000 characters in total. |
| `!b stats` | The bot shows statistics and invite links. |

## Autolink

**Warning.** Confirmation links every proposed pair immediately. Similar names can hide different audiences.

1. Run `!b autolink` in a linked server.
2. Check access on both sides of each match.
3. Within five minutes, run `!b autolink confirm` only if all pairs are safe.

## Server sync

The operator enables server sync with `BF_ADDONS_ENABLED=true` and `BF_ADDON_GUILD_SYNC=true`. Run these commands on Discord.

1. Choose a private channel that the bridge does not relay.
2. Run `!b sync channel here`.
3. Run `!b sync status` there to review the proposed changes.

Use that channel for all sync commands except changing the admin channel itself.

**Warning.** Apply mode lets the bridge change Fluxer settings and Discord posts. Review [what can change](operations.md#write-boundaries) first. Back up before a reset. It deletes the linked Fluxer threads so the bridge can rebuild them.

| Command | Effect |
|---|---|
| `!b sync` or `!b sync status` | Show mode, direction, switches and latest plan. |
| `!b sync channel here` or `!b sync channel off` | Set or clear the admin channel for notices. |
| `!b sync mode dry-run` | Preview server changes without making them. Messages can still cross. |
| `!b sync mode read-only` | Stop server changes and the thread, pin and reaction relays. Ordinary chat continues. |
| `!b sync mode apply` | Allow the bridge to make the changes. This needs an admin channel and `BF_ADDONS_ALLOW_APPLY=true`. |
| `!b sync kill on` or `!b sync kill off` | Pause or resume server changes on this link. The base relay continues. |
| `!b sync enforce on` or `!b sync enforce off` | Choose whether to undo Fluxer changes or just report them. Thread settings still sync both ways in apply mode. |
| `!b sync approve <plan-id>` or `!b sync reject <plan-id>` | Approve or cancel a pending plan for this link. |
| `!b sync history retry` | Restart failed [imports](operations.md#history-import-results). |
| `!b sync reset-threads` | List the Fluxer threads that a reset would delete. |
| `!b sync reset-threads confirm` | Confirm within ten minutes. If the set of threads has changed, preview it again. Watch this channel for results. |

## Owner-only reports

Use 17–20 digits for a server ID here. Reports include servers without channel pairs.

The accounts set in `BF_DISCORD_OWNER_ID` and `BF_FLUXER_OWNER_ID` can run `!b list all` or `!b list <server-id>`. The bot sends these reports by DM, so open your DMs first.

If `!b stats` fails, look in the bridge log for `Statistics query failed:`.

## Help

Run `!b help` for usage in the current server.

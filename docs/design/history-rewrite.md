# Design: native history copies and name sync

**Warning.** The [offline CLI](../../src/tools/historyRewrite.ts) and [name maintenance](../../src/modules/name-sync) are separate operations for a compatible self-hosted Fluxer instance. Neither grants [authorship](native-authors.md). Do not attempt a live repair from this design. Read the [operator runbook](../operations.md#enhanced-fluxer-access) first.

## Goals

1. Each history copy shows the time of its Discord original.
2. History copies have no "*Originally posted …*" line.
3. History copies carry real reactions, the same way live copies do.
4. A history copy of a reply is a real Fluxer reply, the same way live copies are.
5. When a Discord member changes their name, every Fluxer copy of their messages
   shows the new name.

Seamless means: no "(edited)" marks that Discord does not have, no errors in
BananaFederation on either side, and no drift between BananaFederation's maps and Fluxer.

## Input inventory

Measure the selected installation in isolation before planning any operation. Verify every source, target and attachment against the approved manifest. Stop when a copy has no corresponding archived original.

## Key facts

Source: Fluxer commit `58062ed2`.

- Fluxer and Discord use the same epoch: `FLUXER_EPOCH = 1420070400000`
  (`packages/constants/src/Core.ts:3`).
- A message's time comes only from its ID:
  `timestamp: epoch_millis_to_iso(snowflake_to_epoch_millis(message.message_id))`
  (`fluxer_messages/src/shard_impl.rs:1427`). No stored field holds it.
- So a copy whose Fluxer ID equals its Discord message ID shows the Discord time,
  and sorts in Discord order.
- An edit through the API sets `edited_timestamp` when content changes
  (`MessagePersistenceService.ts:605-621`). A webhook edit cannot remove the
  "Originally posted" line without an "(edited)" mark. A database write can.
- Attachment files are stored at `attachments/{channelId}/{attachmentId}/{filename}`
  (`MessageHelpers.ts:133`). A new message ID does not move them.
- A reaction is a row keyed by channel, bucket, message, emoji and **user**
  (`Tables.ts:752-757`). Each reaction belongs to one Fluxer user.

## Part A: one-time rewrite of history copies (goals 1–4)

### What changes for each copy

| Field | Now | After |
|---|---|---|
| Message ID | Fluxer ID from import time | The Discord message ID |
| Bucket and row key | From the old ID | Computed from the new ID |
| Content | Ends with the reactions line and the "Originally posted" line | Both lines removed |
| Reply | Quote embed made by BananaFederation | `message_reference` to the copy of the replied-to message, when that copy is in the same Fluxer channel. Otherwise the quote stays. |
| Reactions | Text line only | One reaction per emoji, by the bot. Unicode emojis always; custom emojis only when guild-sync copied them to Fluxer. |
| `edited_timestamp` | None | The Discord `edited_timestamp`, so "(edited)" shows where Discord shows it. |
| Author name | Name at import time (some are global names) | Current server nickname, as live copies use |
| Attachments, embeds, pins, flags | — | Kept |

Forwarded messages keep their quote embed.

### Copies inside threads are not moved

Fluxer refuses a thread message whose ID is not greater than the thread's
ID: "Thread message id must be greater than the thread id"
(`MessageSendService.ts:267-271`), and thread starter paging relies on it
(`ThreadMessageResponses.ts:200-225`). A thread created in 2026 cannot hold
messages with 2019 IDs. The job skips every copy in a thread channel
(including forum post starters). They keep their date
line. Moving them needs each thread re-keyed to its Discord thread ID first,
which is a separate change.

### Threads (`--threads`)

A second pass moves each guild-sync thread to its Discord thread's ID, so
its copies can then take theirs. A forum post's first message shares the
thread's ID on both platforms, so it moves with the thread. Each thread's
ID is in about 20 fluxer_kv tables (threads, members, channel state,
buckets, messages, reactions, pins, attachment lookups and decay rows,
read states, the parent's THREAD_CREATED message). The job rebuilds every
key from the row and refuses a row whose stored key it cannot rebuild.
In `user_guild_settings`, the user and guild key stays fixed. The move
changes only the old channel ID key in the encoded `channel_overrides` map.
A destination override would lose a preference, so both modes skip that thread.
Apply continues after per-thread errors and exits 1 if any move failed. Connection failures stop the run immediately.
Threads a webhook owns are given to the bot, so copies no longer all show
the OP tag (`fluxer_app/.../ForumChannelUtils.ts:77-81`).

Fluxer serves a file from `attachments/{channelId}/...` of its message's
channel, so `deploy/copy-thread-files.mjs` copies each moved thread's files
to the new path first (`--thread-files` lists them). The thread archive
queue in Valkey and the search documents under old IDs are cleared, and
the forum post search is rebuilt on its next use.

#### Not moved

These production Fluxer tables keep old IDs. The symbols below are in `fluxer_api/src/api/Tables.ts`.

- `recent_mentions` (`RecentMentions`) — A mention may open the old channel or message until the entry expires.
- `recent_mentions_by_guild` (`RecentMentionsByGuild`) — The guild’s mention list may link to the old channel or message.
- `saved_messages` (`SavedMessages`) — A saved link may fail to open the moved message.
- `message_report_submissions_by_reporter` (`MessageReportSubmissionsByReporter`) — The key retains the old channel and message IDs, so a lookup under the moved IDs may miss a previous report.
- `forum_pinned_thread` (`ForumPinnedThread`) — A forum pin may point to the old thread ID.

The row fields are defined in `database/types/UserTypes.ts` (`RecentMentionRow`, `SavedMessageRow`), `Tables.ts` (`RecentMentionsByGuildRow`) and `database/types/ThreadTypes.ts` (`ForumPinnedThreadRow`).

### Search

Fluxer's own listing for search reindexing never scans below
`channel_state.created_bucket` (`MessageDataRepository.ts:152`), and every
new message resets it to the channel's creation bucket
(`MessageDataRepository.ts:547,565`). The job lowers it. Run the search
rebuild before anyone posts in those channels. A later full rebuild needs the
job's bucket step again.

### Limits

- Reaction counts cannot match Discord. A copy shows each emoji once, from the bot.
  Live copies work the same way today.
- Custom emojis that guild-sync did not copy cannot be added as reactions.
- Copies that a linked author edited through BananaFederation's `edit` command do not end
  with the expected lines. The job leaves their content as it is and lists them.

### What else must follow the new ID

Inventory every reference before a move. Fluxer and the bridge commit separately. Treat partial completion as a recovery case.

- Fluxer: `messages`, `message_reactions` (reactions mirrored since import),
  `channel_pins`, `attachment_lookup`, `message_reference` in any message that
  replies to a history copy, `channel_message_buckets` (which buckets hold
  messages, used for paging), and `channel_state.last_message_id` when it points at
  a history copy. Search is rebuilt afterwards.
- BananaFederation: `addon_history_messages.fluxerMessageId`, the history mention table, and
  any pair that points at a history copy.

Before building, check every Fluxer table that holds a message ID against this
list. Fluxer's own types list the candidates
(`fluxer_api/src/api/database/types/{Message,Channel,User,Report}Types.ts`).

### How it runs

**Warning.** Stop on unsupported layouts, uncertain references or missing independent recovery evidence. Keep writers fenced. Never restore an old snapshot over newer user activity.

Run `node dist/tools/historyRewrite.js` with no flags to preview the channel plan on an isolated copy. Compare expected and observed counts, links, permissions, webhooks, attachment hashes, replies and search results. Review a separate thread plan where needed. Preserve the original object inventory, file manifest and receipts. The [CLI](../../src/tools/historyRewrite.ts) lists the modes. An operation requires separate approval of its pause, capture and rollback plan.

### Safety

Read the [operator runbook](../operations.md) before using the CLI.
Current safeguards are narrower than the original design goals.

- The CLI rejects unknown flags, a shadowed KV relation, changed column types
  and a changed primary key. It checks other database sessions before apply.
  Use an external maintenance fence. Validate the Fluxer build, triggers,
  key encoding, migration markers and API behavior independently.
- Bucket maintenance requires both `--buckets` and `--apply`.
- Channel moves require matching webhook ownership. Recovery checks the
  replacement ID and channel. Thread moves require an active sync-created
  mapping, the linked guild and parent, and matching webhook evidence.
  Search invalidation is scoped to the affected guild.
- Moving a thread rekeys related records, including native replies and
  reference metadata. Cross-database commits are separate. Rehearse the
  coordinated restore before moving any real thread.
- The job uses privileged credentials. Keep them away from the bot.

## Part B: name sync (goal 5)

### Triggers

- Discord `guildMemberUpdate`: server nickname changed.
- Discord `userUpdate`: global name or username changed.
- Startup: compare current members with the archive's member snapshots, to catch
  changes made while BananaFederation was down.

### What it does

1. Work out the new name the same way the relay does: server nickname, then global
   name, then username, cut to Fluxer's limit.
2. Find every Fluxer copy by that member: history copies through
   `addon_history_messages.discordAuthorId`, live and thread copies through the
   archive's author column. New live copies record the author when they are sent.
3. Update `webhook_name` on those rows, in batches, with the same ownership guard.
4. Send a flags-only webhook edit for each member's most recent copies in each
   channel. It pushes the new name to open apps at once and adds no "(edited)"
   mark. Older copies show the new name when the channel is next loaded.

### Limits

- **Discord copies of Fluxer messages keep their old name.** Discord stores the
  name on each webhook message and has no way to change it.
- **Avatars are not covered yet.** A webhook copy stores an avatar hash. I have not
  confirmed whether Fluxer stores webhook avatars per webhook. This needs research
  before avatars can follow.

### Access

Use the [scoped role and approved target grants](../operations.md#enhanced-fluxer-access) for online maintenance. The offline job needs a separate administrative context. Never grant those privileges to the application. The bot represents reactions. Member reactions and [ownership changes](native-authors.md) remain unsupported.

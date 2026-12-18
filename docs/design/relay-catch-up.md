# Relay catch-up

This record helps contributors trace catch-up after downtime. Metrics call it channel recovery.

[Channel recovery](../../src/modules/relay/catchUp) belongs to the base relay. [Thread recovery](../../src/modules/threads/threadCatchUp.ts) belongs to guild sync. They have different coverage.

## Channel recovery

- Start after add-on initialization. Wait up to 120 seconds for both clients and relay bindings. Retry incomplete work after 60 seconds. Wait ten minutes after an idle pass. Run one pass at a time. See [scheduling](../../src/modules/relay/catchUp/runtime.ts).
- Read each direction independently. Start after the latest of its durable scan cursor, link creation boundary and maximum age boundary. A newer live message or import cannot prove earlier coverage.
- Read at most one page per direction per pass. Sort by numeric snowflake. Skip duplicate IDs, own bot, the link’s own webhook, commands and join messages. Reuse the live sender. Check the retry queue, message links and available history records before sending. Serialize live creates, edits and deletes with the scan for that source channel, including between passes.
- Save a monotonic checkpoint only after the page was processed. Record a link, history pair or queue entry before advancing. Invalid cursors, failed reads, failures to record a message or a deadline inside a page prevent advancement. A full page schedules continuation. A missing channel counts as a failure. An unsupported channel type is skipped.
- Bound one pass to 1,000 links, ten minutes of starting work and 30 seconds per list wait. Rotate the starting link. More than 1,000 guild links stops the scan. Allow 1.05 seconds between handoffs. The wait deadline cannot cancel an SDK operation already in progress.

A checkpoint shows how far the scan got. A handoff means the bridge recorded a message link, an import or a queued send. It does not prove delivery. Queue expiry, destination deletion or an old copy with different contents can coexist with a complete scan. If the copy check fails, the bridge logs a warning and relays the live message. Recovery depends on the source remaining readable and inside the configured window. Missed content may age out.

## Thread and forum recovery

**Warning.** The first scan under [migration 00018](../../src/core/db/moduleMigrations/00018-thread-recovery.ts) can revisit the full configured age window. Review unrecorded legacy posts before enabling a candidate. A pre-upgrade send with no surviving mapping can still duplicate.

[Startup](../../src/modules/threads/threadCatchUpStart.ts) holds up to 1,000 live creates. Further creates go directly to the relay. Live edits and deletes take precedence over a stale page. The relay remembers changes to up to 1,000 messages during the pass. Overflow prevents further scanned sends until the pass ends.

- Read active threads on both sides. Start at the later of the age floor and the last completed page for this thread mapping and direction. The newest copied reply can coexist with an earlier gap.
- Validate page IDs and thread scope before sending. Check message mappings, history coverage and forum starters. Keep filtered raw IDs for pagination. Commit a checkpoint only for an active pair after the full page succeeds. A failed send, pending reply, interruption inside the page or stale pair leaves that page open.
- [Reserve each ordinary thread reply](../../src/modules/threads/threadRecovery.ts) before the send. Store identifiers and time only. Save a valid receipt before finalizing. Insert the mapping and remove the reservation in one statement. A later attempt can repair that mapping without repeating the POST. Release the reservation if the send throws or returns an invalid ID. A lost response can lead to a duplicate on retry. If the destination accepts a live thread reply but the bridge fails to save its receipt, the bridge sends the reply again after about five minutes.
- [Park failed live replies](../../src/modules/threads/threadRelay.ts) for ordered retry. The relay checks parked threads every 15 seconds and after each sync cycle. A new reply can also trigger a retry. Waiting for a fresh reservation does not count toward the three failed retries. Parked replies expire after six hours. An unrecorded structure write stops add-ons instead of entering this retry path.
- A reset drops the checkpoint with its mapping. Reservations survive reset. The single writer can reclaim an unreceipted reservation from a previous process immediately. If cleanup fails in this process, a later attempt can reclaim the reservation once it is older than five minutes and the send has ended. Saved receipts never expire. Forum starter creation and history imports use separate paths.

The startup pass covers at most 50 linked guilds, 500 active threads per side and ten pages per thread. More than 50 guilds fails the listing. The pass has a ten-minute budget for starting work. A request can outlive its wait deadline. Unread sides, incomplete threads and failures appear in the startup report. Continuation requires another startup with the source still active and within the age window. There is no recurring thread scan.

## Settings

See [configuration](../configuration.md#postgresql-and-relay) for the age window and page size. Turning off `BF_RELAY_CATCH_UP` disables recovery scans and live checks for existing messages. The bridge still processes events in channel order.

## Channel delivery

With the [queue](../../src/modules/relay/MessageQueueService.ts) enabled, ordinary channel creates and replays use a unique row per direction and source message. Run a single writer. The in-process locks coordinate gateway events, scans and drains within that writer.

1. Check for a queued copy or a recorded message link. Resolve the target and webhook.
2. Save a reservation with the payload before the webhook POST. A failed reservation stops the send.
3. On a valid destination ID, save the receipt before creating the message link. Delete the row only after linking. A drain can finish a pending link without sending again. A conflicting receipt stays for review.
4. On a timeout, lost response, invalid ID or HTTP 5xx, keep the payload and retry. A retry after a lost response can post a second copy. If both receipt writes fail after a confirmed send, create the message link from the delivered ID without sending again. An interruption during the POST leaves the reservation in place. The next drain sends it.
5. Retry every 30 seconds. See [the retry delay](../../src/modules/relay/relayAttempt.ts). On a rate limit or recognized Fluxer block, honor longer retry guidance up to one day, subject to expiry. A drain started by platform recovery retries failed rows for that destination at once. It never bypasses a rate limit. A rejected reply or sticker can use the existing field fallback. Other permanent request failures discard the body.

Drains process up to 100 rows per pass. They run at startup, on recovery and every 30 seconds. A queued edit replaces the unsent payload without extending its lifetime. A delete cancels unsent work. A change after a saved receipt first completes the mapping. An edit replaces the payload of an interrupted send. A delete cancels its retry. Failed edits and missed events still require investigation.

Payloads expire after `BF_QUEUE_TTL_MS` (five minutes by default) or 20 failed attempts. The drain clears expired bodies. A long outage can exceed this window. Unsent terminal records age out seven days after enqueue or at TTL if longer. Interrupted sends expire like other unsent work. Unresolved receipts survive expiry. Each successful delivery adds database writes. Measure latency and backlog before rollout.

## Limits of the evidence

The database and remote webhook cannot commit atomically. The queue prefers delivery over omission. A lost response can therefore produce a second copy. Even a recorded send can need repair. Channel reservations require the queue. Ordinary thread replies use the add-on reservation independently. Join notices, forum creation, history imports and queue-disabled channel sends have separate behavior. Legacy queued payloads have no pre-send reservation evidence. Review them before an upgrade.

The scan cannot infer a delete from absence. It does not compare existing message bodies, attachments, pins or reactions. It does not guarantee a gap-free destination or replay downtime edits. Never delete a link or advance a cursor manually to force a retry.

## History delivery

The [history sender](../../src/wiring/historyPorts.ts) requires a message ID. It checks channel and webhook IDs when present. The [store](../../src/modules/history/store.ts) saves the final submitted text hash with the receipt. It checks the attempt ID before changing a reservation.

The [importer](../../src/modules/history/importer.ts) reconciles unfinished sends before processing the next page. It checks recent messages against the recorded webhook, text hash when available, and existing history and relay claims. See [retry behavior and duplicate risks](../operations.md#unconfirmed-history-delivery).

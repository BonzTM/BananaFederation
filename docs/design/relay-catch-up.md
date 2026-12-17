# Relay recovery

[Channel recovery](../../src/relay-extras/catchUp) belongs to the base relay. [Thread recovery](../../src/guild-sync/threadCatchUp.ts) belongs to guild sync. They have different coverage.

## Channel recovery

- Start after add-on initialization. Wait up to 120 seconds for both clients and relay bindings. Retry incomplete work after 60 seconds. Wait ten minutes after an idle pass. Run one pass at a time. See [scheduling](../../src/relay-extras/catchUp/runtime.ts).
- Read each direction independently. Start after the latest of its durable scan cursor, link creation boundary and maximum age boundary. A newer live message or import cannot prove earlier coverage.
- Read at most one page per direction per pass. Sort by numeric snowflake. Skip duplicate IDs, own bot, the link’s own webhook, commands and join messages. Reuse the live sender. Check the retry queue, message links and available history records before sending. Serialize live creates, edits and deletes with the scan for that source channel, including between passes.
- Save a monotonic checkpoint only after the page was processed. A new handoff needs a recorded link, history pair or queue entry. Invalid cursors, failed reads, failed handoffs or a deadline inside a page prevent advancement. A full page schedules continuation. A missing channel counts as a failure. An unsupported channel type is skipped.
- Bound one pass to 1,000 links, ten minutes of starting work and 30 seconds per list wait. Rotate the starting link. More than 1,000 guild links stops the scan. Allow 1.05 seconds between handoffs. The wait deadline cannot cancel an SDK operation already in progress.

A checkpoint records **handoff coverage**. Queue expiry, destination deletion or an old copy with different contents can coexist with a complete scan. If the copy check fails, the bridge logs a warning and relays the live message. Recovery depends on the source remaining readable and inside the configured window. Missed content may age out.

## Thread and forum recovery

**Upgrade warning.** The first scan under [migration 00018](../../src/addons/db/migrations/00018-thread-recovery.ts) can revisit the full configured age window. Review unrecorded legacy posts before enabling a candidate. A pre-upgrade send with no surviving mapping can still duplicate.

[Startup](../../src/guild-sync/threadCatchUpStart.ts) holds up to 1,000 live creates. Further creates go directly to the relay. Live edits and deletes take precedence over a stale page. The relay remembers changes to up to 1,000 messages during the pass. Overflow prevents further scanned sends until the pass ends.

- Read active threads on both sides. Start at the later of the age floor and the last completed page for this thread mapping and direction. The newest copied reply can coexist with an earlier gap.
- Validate page IDs and thread scope before sending. Check message mappings, history coverage and forum starters. Keep filtered raw IDs for pagination. Commit a checkpoint only for an active pair after the full page succeeds. A failed send, pending reply, interruption inside the page or stale pair leaves that page open.
- [Reserve each ordinary thread reply](../../src/guild-sync/threadRecovery.ts) before the send. Store identifiers and time only. Save a valid receipt before finalizing. Insert the mapping and remove the reservation in one statement. A later attempt can repair that mapping without repeating the POST. Release the reservation if the send throws or returns an invalid ID. A lost response can lead to a duplicate on retry. If the destination accepts a live thread reply but the bridge fails to save its receipt, the bridge sends the reply again after about five minutes.
- [Park failed live replies](../../src/guild-sync/threadRelay.ts) for ordered retry. The relay checks parked threads every 15 seconds and after each sync cycle. A new reply can also trigger a retry. Waiting for a fresh reservation does not count toward the three failed retries. Parked replies expire after six hours. An unrecorded structure write stops add-ons instead of entering this retry path.
- A reset drops the checkpoint with its mapping. Reservations survive reset. The single writer can reclaim an unreceipted reservation from a previous process immediately. If cleanup fails in this process, a later attempt can reclaim the reservation once it is older than five minutes and the send has ended. Saved receipts never expire. Forum starter creation and history imports use separate paths.

The startup pass covers at most 50 linked guilds, 500 active threads per side and ten pages per thread. More than 50 guilds fails the listing. The pass has a ten-minute budget for starting work. A request can outlive its wait deadline. Unread sides, incomplete threads and failures appear in the startup report. Continuation requires another startup with the source still active and within the age window. There is no recurring thread scan.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `BF_RELAY_CATCH_UP` | on | Strict boolean. Off disables both recovery scans and live copy checks. Channel event ordering stays active. |
| `BF_RELAY_CATCH_UP_MAX_AGE_HOURS` | 24 | 1–168 hours. A rolling lower bound. |
| `BF_RELAY_CATCH_UP_MAX_MESSAGES` | 100 | 1–100 raw events per page and direction. |

## Channel delivery

With the [queue](../../src/services/MessageQueueService.ts) enabled, ordinary channel creates and replays use a unique row per direction and source message. Run a single writer. The in-process locks coordinate gateway events, scans and drains within that writer.

1. Check for a queued copy or a recorded message link. Resolve the target and webhook.
2. Save a reservation with the payload before the webhook POST. A failed reservation stops the send.
3. On a valid destination ID, save the receipt before creating the message link. Delete the row only after linking. A drain can finish a pending link without sending again. A conflicting receipt stays for review.
4. On a timeout, lost response, invalid ID or HTTP 5xx, keep the payload and retry. A retry after a lost response can post a second copy. If both receipt writes fail after a confirmed send, create the message link from the delivered ID without sending again. An interruption during the POST leaves the reservation in place. The next drain sends it.
5. Retry every 30 seconds. See [the retry delay](../../src/services/relayAttempt.ts). On a rate limit or recognized Fluxer block, honor longer retry guidance up to one day, subject to expiry. A drain started by platform recovery retries failed rows for that destination at once. It never bypasses a rate limit. A rejected reply or sticker can use the existing field fallback. Other permanent request failures discard the body.

Drains process up to 100 rows per pass. They run at startup, on recovery and every 30 seconds. A queued edit replaces the unsent payload without extending its lifetime. A delete cancels unsent work. A change after a saved receipt first completes the mapping. An edit replaces the payload of an interrupted send. A delete cancels its retry. Failed edits and missed events still require investigation.

Payloads expire after `BF_QUEUE_TTL_MS` (five minutes by default) or 20 failed attempts. The drain clears expired bodies. A long outage can exceed this window. Unsent terminal records age out seven days after enqueue or at TTL if longer. Interrupted sends expire like other unsent work. Unresolved receipts survive expiry. Each successful delivery adds database writes. Measure latency and backlog before rollout.

## Limits of the evidence

The database and remote webhook cannot commit atomically. The queue prefers delivery over omission. A lost response can therefore produce a second copy. A handoff can still need repair. Channel reservations require the queue. Ordinary thread replies use the add-on reservation independently. Join notices, forum creation, history imports and queue-disabled channel sends have separate behavior. Legacy queued payloads have no pre-send reservation evidence. Review them before an upgrade.

The scan cannot infer a delete from absence. It does not compare existing message bodies, attachments, pins or reactions. It does not guarantee a gap-free destination or replay downtime edits. Never delete a link or advance a cursor manually to force a retry.

## Independent copy review

The [operator command](../operations.md#read-only-copy-review) has no writer or scheduling path. It reads a BananaFederation PostgreSQL snapshot and can request individual Fluxer messages or a [destination page](../operations.md#destination-scan). Keep origin freshness, mapping state, provider visibility and content comparison separate. A receipt without a link can identify a destination for inspection. It cannot authorize a retry. A confirmed missing Fluxer ID gives no evidence about who removed it. An archived Discord ID without a mapping can reflect policy, direction, import routing or an earlier link generation. Preserve these distinctions during review.

## History delivery evidence

The [history sender](../../src/guild-sync/relayBridge.ts) disables server-error fallbacks for import POSTs. It checks the returned message ID, target channel or thread and webhook. The [store](../../src/history/store.ts) accepts a receipt only for an unfinished source and saves its final submitted text hash in the same update. Removing a completed record requires its expected ID. Releasing a rejected send requires an unfinished record.

The [history importer](../../src/history/importer.ts) checks for unfinished sends before each job step and after failure. It holds the affected job for [operator review](../operations.md#unconfirmed-history-delivery). The previous recent-message lookup could confuse identical texts or miss an older post. A destination scan provides candidates only. It never supplies a receipt to a writer.

[History resolution](../operations.md#resolving-a-held-history-import) is a separate, opt-in owner command. Each new reservation has an attempt ID. A failed local settlement can retain the validated response against that attempt. Preview and confirmation check the current source and any returned destination. The final transaction checks local authorization, route and delivery claims again before it changes the reservation and writes the audit entry. Remote state can change after the reads. A crash or timeout without saved evidence leaves the job blocked.

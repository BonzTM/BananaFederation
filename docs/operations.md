# Operating BananaFederation

This runbook describes the pre-release code. Use fresh storage and dedicated bots in private test servers. Keep one active bridge process. Do not promote an image until the restore exercise and permission checks below pass.

## Write boundaries

| Writer | Scope and controls |
| --- | --- |
| [Base relay](../src/index.ts) | Gateway traffic, commands, webhook creation and delivery, message links, queue, channel recovery, health and dashboard are independent of add-on mode. Stopping add-ons does not stop these writers. |
| [Structure](../src/guild-sync/cycle.ts) | Discord-led structural apply requires process permission and a guild decision. Review adoption, exclusions, privileged roles, effective visibility, overwrites and destructive plans. [Thread settings](design/two-way-thread-settings.md) have a two-sided policy. |
| [Thread relay](../src/guild-sync/threadRelay.ts), [pins and reactions](../src/relay-extras) | Can write in dry-run. Read-only stops this add-on relay. The bot represents a reaction, not each participant. |
| [History](../src/history/index.ts) | Import and mirror writes require eligible direction and apply. Inspect opt-outs, mention rendering, archived thread state, failures and exclusions. A failure after reopening a thread requires a state check. |
| [Identity](../src/identity) | DM linking can store associations. Membership and moderation writes require eligible scope. Check mapped destination roles and privileged overwrites against fresh snapshots. Removing a link creates cleanup obligations for the guild links present at unlink. Check unresolved cleanup before decommissioning. |
| [Archive](../src/archive) | Reads Discord and persists local data even outside apply. Contains personal data, including metadata after text redaction. Protect the file volume and database together. Verify deletions, opt-outs, shared content and retention in backups. |
| [Name maintenance](../src/name-sync/index.ts) | Apply-only maintenance on Discord-led links. Uses scoped SQL functions for names, bot thread ownership and search floors. Recent copies can also get a flags-only webhook edit. This does not transfer real-user authorship. |
| [Offline CLI](../src/history-rewrite/cli.ts) | Independent privileged process. The add-on kill switch does not govern it. Use only with separate authorization and an isolated rehearsal. |

**Warning.** Dry-run, read-only and disabled add-ons are insufficient as an air gap. Deny gateway, webhook and external database egress before starting any restore or staging copy. Never mount production credentials into a test.

## Candidate upgrade

**Warning.** This procedure applies only to BananaFederation installations. Do not attach another application’s database, queue, webhooks, bot accounts or volumes. There is no in-place upgrade or automatic import.

1. Record the running source revision, image digest, configuration references, database versions, schema versions, archive mount, ownership and size. Capture unresolved work and webhook bindings. Do not copy token values into a report.
2. Prepare the coordinated recovery point below. Verify it in isolation. Schedule an outage if a consistent snapshot cannot be taken online.
3. Build from reviewed source with Node 24 and pnpm 10.27.0. Pin the resulting image digest. The runtime uses UID/GID 1000. Verify write access to `/config` and the configured archive directory with an isolated volume. Preserve existing volume ownership until a migration is approved.
4. Confirm sufficient storage, PostgreSQL reachability, statement duration and concurrent connection capacity. The application database uses 10-second connect and lock timeouts and a 60-second statement timeout. Time large migrations in rehearsal. Stop on a timeout.
5. Run the [queue preflight](#queue-inspection) on the restored copy. Resolve duplicate groups before migration. Review any remaining legacy entries for possible prior delivery. Check [unfinished history imports](#unconfirmed-history-delivery) before starting or reverting a writer. Fence the old writer. Keep the prior image, SQL definitions, grants, database and files. Check that no second replica or scheduled maintenance writer can start.
6. If using name maintenance, stage its matching [SQL and scope](#enhanced-fluxer-access) first. The previous unscoped signatures are removed. Leave this add-on disabled until grants and negative tests are complete.
7. Test one candidate with disposable inputs. [Base migration 00003](../src/db/migrations/00003-relay-recovery.ts) adds delivery reservations, receipts, retry timing, a unique source index and directional checkpoints. [Add-on migration 00017](../src/addons/db/migrations/00017-identity-cleanup.ts) adds durable unlink cleanup on PostgreSQL. [Add-on migration 00018](../src/addons/db/migrations/00018-thread-recovery.ts) adds thread checkpoints and reservations. Add-on migration [00019](../src/addons/db/migrations/00019-archive-review.ts) adds archive review checkpoints. [00020](#resolving-a-held-history-import) adds history delivery evidence. Review the [first scan](design/relay-catch-up.md#thread-and-forum-recovery) before allowing a candidate to send. Both runners execute on startup when applicable.
8. Verify a second startup, no pending migrations, dashboard authentication, privately scoped metrics, both gateways and a private channel canary. Check create, reply, attachment, edit, delete, reconnect and a real permission denial. Review the configured catch-up window before allowing any historical send.
9. Re-enable approved capabilities one at a time. Stop on unexplained access changes, missing receipts, repeated reconnects, duplicate copies, migration failures or missing archive bytes. Reconcile before resuming.

## Queue inspection

**Warning.** Queue identifiers can identify private messages. Keep output private. Inspect a fenced snapshot for a consistent list. An in-flight send and an interrupted send can look identical. Do not requeue or delete an unknown entry. Do not disable the queue or downgrade while unresolved work remains.

The [inspection CLI](../src/relay-extras/queueReviewCli.ts) opens only the BananaFederation database. It runs no migrations or clients. It reads the exported environment directly. It needs no bot tokens. Use a read-only account or volume.

- For SQLite set `BF_DB_DIALECT=sqlite` and `BF_CONFIG_PATH` to the directory containing the existing `bananafederation.sqlite`.
- For PostgreSQL set `BF_DB_DIALECT=postgres`, `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` or `BF_DB_PASS`. Port `BF_DB_PORT` defaults to 5432. The session requests read-only transactions.
- Before migration run `node dist/relay-extras/queueReviewCli.js --preflight`. Check total entries and duplicate groups by direction and source ID. Exit 2 means conflicts. The unique index refuses these rows. Preserve both records for investigation. Exit 1 means inspection failed. Exit 0 describes uniqueness only.
- After migration run `node dist/relay-extras/queueReviewCli.js`. Read up to 100 entries per call. Continue with `--after UUID` using the returned `next` until null. The [projection](../src/relay-extras/queueReview.ts) excludes payloads, arbitrary errors and credentials. Missing or malformed message IDs appear as null.

| State | Operator action |
| --- | --- |
| `pending` | Check throttling, database access and the retry window. A drain can still send. |
| `in_flight` | A send is in progress or was interrupted. The next eligible drain retries an interrupted send without a link or receipt. A duplicate is possible. |
| `receipt` | Verify the destination ID and mapping. The worker can retry linking until the attempt cap. Preserve a conflict for repair. |
| `terminal` | Review expiry, rejection or failed edits. Verify the source and destination before planning a repair. |

For PostgreSQL after add-on migration 00018, run `node dist/relay-extras/queueReviewCli.js --threads`. Continue with `--threads --after UUID`. Inspect both thread IDs, side, source ID and any destination receipt. An `unknown` row can indicate preparation failed, the provider rejected the request or a response was lost. Treat all three as unresolved. A `receipt` row can finish linking when the relay next sees the same reply under the same mapping. These holds survive a reset and block migration rollback. Inspect them even when the channel queue gauge is zero.

The CLI cannot authorize or apply repairs. See [channel delivery](design/relay-catch-up.md#channel-delivery) for scope and retention.

## Read-only copy review

**Warning.** Reports contain private channel and message IDs. The optional `--fetch` flag sends a bot credential to the configured Fluxer API. Verify the exact trusted HTTPS origin and path before enabling remote reads. Use a separate, narrowly authorized credential. Keep reports and snapshots private. This tool cannot post, edit, delete, resend, clear a hold or advance a relay cursor.

1. Use an isolated, immutable BananaFederation PostgreSQL snapshot with base migration 00003 and add-on migrations through 00018 or later. Use a read-only account. Set `BF_DB_DIALECT=postgres`, `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE`. Set `BF_DB_PORT` for a non-default port. The command reads process settings directly. It does not load an environment file or start either gateway.
2. Choose a scope and the exact Discord and Fluxer IDs. Use `channel` for a channel link, `thread` for an active thread mapping or `history` for an import job's source and actual destination. For an import into an archive thread, use that thread as the destination. Check each applicable scope separately.
3. Run the local inventory first. Replace the example numbers with the chosen pair. The default command needs no platform credentials. Message text, filenames, rendered hashes, webhook credentials and queue payloads stay out of the default inventory.
4. For approved remote inspection, supply `BF_FLUXER_API_URL` and `BF_FLUXER_TOKEN_FILE` through the environment. Specify the API base before the version segment, such as `https://chat.example.com/api`. The [reader](../src/relay-extras/copyReview/client.ts) appends `/v1`. This comparison issues individual message GET requests. The separate [destination scan](#destination-scan) reads a whole page. It refuses redirects and has no automatic retries. A snapshot and the currently visible Fluxer messages can represent different points in time.
5. Continue the same scope with `--after` and the returned `next` value. The cursor follows database text order. It carries no time or delivery guarantee. A completed page with `next: null` ends this scope. On an incomplete page, investigate the cause before resuming. A null cursor on an incomplete page means restart from the beginning.

~~~sh
node dist/relay-extras/copyReview/cli.js channel 200 400
node dist/relay-extras/copyReview/cli.js channel 200 400 --fetch
node dist/relay-extras/copyReview/cli.js channel 200 400 --after 34 --fetch
node dist/relay-extras/copyReview/cli.js thread 201 401
node dist/relay-extras/copyReview/cli.js history 200 410
~~~

The [inventory](../src/relay-extras/copyReview/store.ts) joins channel and thread mappings with Discord-origin holds and available archived messages. History checks cover only recorded imports for that target. No archive row means the source is absent from the snapshot. The tool does not query Discord. A missing archive row cannot establish deletion. A thread requires the archived Discord parent and its channel link to verify a webhook. A replaced webhook or mapping needs independent provenance checks.

| Report evidence | Interpretation |
| --- | --- |
| `unmapped`, `unknown`, `pending`, `terminal`, `conflict` | No safe delivery conclusion. No remote request for that entry. Check scope, eligibility, old routes and the [queue](#queue-inspection). |
| `receipt` | A destination ID supports inspection. The delivery record still needs review even if the observed fields agree. |
| `protected`, `reverse` | Skip redactions, known opt-outs and identified Discord copies originating from Fluxer. |
| `missing` | The exact Fluxer GET returned HTTP 404 and `UNKNOWN_MESSAGE`. A generic 404, unknown channel or denial cannot establish a missing copy. |
| `wrongWebhook`, `unverifiedWebhook` | Attribution differs or the expected webhook is unavailable. Do not trust content similarity as ownership evidence. |
| `plainMatch`, `plainDiffers` | Compare archived plain text with Fluxer using the bridge's [line ending and outer whitespace normalization](../src/history/format.ts). Mentions, polls, custom emoji, sticker transformations and changed file metadata can make comparisons inconclusive. |
| `renderMatch`, `renderDiffers`, `noHash` | Compare an import against its saved rendered text hash. A match does not prove the source revision is current. `editedAfterImport` keeps later edits unresolved even when the hash agrees. |
| `metadataMatch`, `fewer`, `different`, `extra` | Compare filename and byte-size pairs including duplicates. The inspector never downloads attachments. File fallback notices, stickers and forwards can change the representation. |

A [report](../src/relay-extras/copyReview/report.ts) contains at most 25 entries. Remote reads run sequentially with a 300 ms pause, a 10-second request limit, a 512 KiB decoded response cap and a 90-second page budget after database inspection. Authorization failures, throttling, unavailable targets, invalid destination responses and transport failures stop the page. Resume after the last processed ID. Reports contain no message bodies, file names, raw provider errors or hashes.

Exit 0 means a completed local inventory or a nonempty comparison page with all checked fields matching. Exit 1 means an incomplete check. Exit 2 means an empty comparison page or at least one difference, unresolved entry or skipped record. In comparison mode, `findings` counts all entries outside `counts.matches`. Use `counts.differences` to isolate observed differences. In inventory mode, `findings` is null. Neither a match nor a difference authorizes a repair. The comparison excludes full rendering, binary contents, pins, reactions, ownership transfers and unrecorded destination messages.

### Destination scan

**Warning.** A page includes unrelated posts and can include content from users who opted out of import. Use only with permission to read the entire target. The reader discards bodies, authors and attachment data. Keep IDs and cursors private. A page cursor can identify an unrelated post.

1. Use the same isolated PostgreSQL snapshot, trusted HTTPS origin and restricted Fluxer credentials as for [copy review](#read-only-copy-review).
2. Choose the exact pair. Run one page with `scan` and `--fetch`. Channel scans use the current webhook. Thread scans need an active mapping and a known parent webhook. History scans use up to 100 distinct recorded webhooks for that source and target, including unfinished imports.
3. Continue with the returned `next` value as `--before`. This is a **Fluxer** ID. Keep the same pair and snapshot. Continue through short pages and pages with no candidates. Stop on a completed empty page with `next: null`. Restart from the newest page to check later arrivals.
4. On an incomplete page, keep the previous cursor. Check access, API limits and the route before retrying. If the command exits without a report, keep the same cursor.

~~~sh
node dist/relay-extras/copyReview/cli.js scan channel 200 400 --fetch
node dist/relay-extras/copyReview/cli.js scan channel 200 400 --before 810 --fetch
node dist/relay-extras/copyReview/cli.js scan thread 201 401 --fetch
node dist/relay-extras/copyReview/cli.js scan history 200 410 --fetch
~~~

The [scan](../src/relay-extras/copyReview/scan.ts) makes one list GET with a limit of 25, a 10-second deadline and a 512 KiB decoded response limit. Missing access, throttling, duplicate IDs, a wrong target, an oversized page or a nondecreasing cursor stop the scan. It has no automatic retry, repair or checkpoint write.

| Result | Meaning |
| --- | --- |
| `channel`, `thread`, `history` | A single aligned record accounts for the destination ID. A shared webhook can deliver both live and historical copies. Check the source revision separately. |
| `receipt` | A delivery receipt still needs review. Check the appropriate queue, thread reservation or held history import. |
| `conflict` | Several records claim the ID, a route disagrees or a hold conflicts with a mapping. Preserve all evidence. |
| `unrecorded` | The observed webhook matches, but the snapshot has no corresponding message ID or delivery receipt. Possible causes include an interrupted send, a newer post, an intentionally untracked notice or a shared webhook. |
| `other` | Count of posts outside the selected webhook set. Old bindings and messages without webhook attribution can fall outside coverage. |

Exit 0 means no findings on this page, including an empty page. Exit 1 means incomplete inspection. Exit 2 means at least one receipt, conflict or unrecorded post. A scan can miss deleted, inaccessible or reattributed posts. A matching webhook does not establish ownership.

### Unconfirmed history delivery

**Warning.** Older builds can adopt an unrelated post or repeat a send when an unfinished reservation exists. Keep history writers stopped during rollback until all such records have been reviewed. Never clear the reservation, change the database or replay a post based on a text match or an empty scan.

The [importer](../src/history/importer.ts) leaves an unfinished reservation and fails the affected job when the send outcome is uncertain. Examples include a timeout, HTTP 5xx, a missing or mismatched webhook receipt and a failed receipt write. A crash before the POST can leave the same record. The [retry command](../src/guild-sync/command.ts) skips failed jobs with unfinished reservations. Other eligible failures retain their retry behavior. An explicit upload rejection can still trigger one attempt without the files.

1. Preserve the failure notice, route, snapshot and relevant operator logs. Keep them private.
2. Run local `history` inventory for the source and actual target. Look for `delivery: "unknown"`. For an archive thread, select the thread ID.
3. If authorized, run the [destination scan](#destination-scan) on that pair. Check other routes and preexisting mappings before attributing any post.
4. Use [history resolution](#resolving-a-held-history-import) only if the inventory reports saved evidence. Leave other deliveries on hold. A scan cannot prove the outcome of the original request.

New history receipts store the normalized final submitted text hash with the destination ID, including file notices. Before confirmation, an unfinished hash describes intended text. Earlier records can contain a pre-fallback hash. Later edits can replace the hash. The fork has no immutable revision history.

### Resolving a held history import

**Warning.** Confirmation changes BananaFederation records. Use a private, unbridged sync admin channel. Keep the confirmation code private. Do not enable apply mode on a running bridge just to inspect a hold. It permits other writes.

The [history store](../src/history/store.ts) makes one separate attempt to save the outcome when the normal receipt update or rejection cleanup fails. Inventory still shows `delivery: "unknown"` until resolution. For visible holds, the optional `evidence` field describes the saved outcome.

| Evidence | Permitted action |
| --- | --- |
| `receipt` | Record the exact returned ID and final text hash after checking the Fluxer post, target, webhook and text. |
| `rejection` | Remove the reservation after a [supported rejection](../src/history/recovery/outcome.ts). The message becomes eligible for a later retry. |
| Absent | Keep the hold. Examples include a lost response, a crash, failure of both database writes and older reservations. |

The [command](../src/history/recovery/service.ts) is disabled by default. It requires PostgreSQL, enabled guild sync and history add-ons, `BF_ADDONS_ALLOW_APPLY=true`, a Discord-to-Fluxer link in apply mode and an inactive kill switch. Receipt checks use the bot token and a trusted HTTPS `BF_FLUXER_API_URL`. No Fluxer database access is required.

1. During approved startup, set `BF_HISTORY_RECOVERY_SCOPE` to four decimal IDs in this order, separated by single colons — Discord operator, Discord guild, Discord source channel or thread, actual Fluxer target. Use the archive thread ID when applicable.
2. As the named server owner or named `BF_DISCORD_OWNER_ID`, request a preview in the configured sync admin channel. Use the configured command prefix. The example uses the default.
3. Check the source, target and action. Stop if any detail is unexpected.
4. Confirm on the same process within two minutes. Use the UUID from the preview. A fresh preview replaces the previous one.
5. Check the audit entry and fresh inventory before any retry. If the reply was lost, check both before issuing another command.
6. Remove the grant at the end of maintenance and restart under the approved configuration.

~~~text
!b sync history resolve DISCORD_MESSAGE_ID
!b sync history resolve DISCORD_MESSAGE_ID confirm UUID
~~~

Both steps check the current Discord source, author, revision, route, exclusions, consent and conflicting claims. Review and recovery share the [route check](../src/history/route.ts). If more than one guild link claims the pair, stop and preserve the records. The operator cannot select a destination post. The [transaction](../src/history/recovery/store.ts) rechecks local records after provider reads. It takes the sync and history writer locks. It requests the audit table, relay tables and held history row with `NOWAIT`. A conflicting lock prevents confirmation before the history update. Wait for the writer to finish before requesting a new preview. Other writers may pause during commit. The same transaction writes `history-confirm` or `history-release` to `addon_audit_log` with operator and delivery IDs. It excludes message text, hashes and confirmation codes.

Resolution sends no post, moves no cursor and leaves the job stopped. **Warning.** `!b sync history retry` can restart **all eligible failed history jobs on the link**. Review those jobs first. An unresolved hold also blocks thread reset and restoration of the affected copy or its parent.

[Add-on migration 00020](../src/addons/db/migrations/00020-history-outcomes.ts) runs at add-on startup even with recovery disabled. It adds nullable attempt and outcome fields. It uses the existing delivery ID index. The [two-stage constraint check](https://www.postgresql.org/docs/16/sql-altertable.html) releases the exclusive table lock before validating existing rows. Rehearse the lock wait and validation scan on a restored snapshot. It supplies no evidence for older sends.

**Warning.** A failed add-on migration [leaves the base relay running](../src/addons/db/migrator.ts). Check the add-on migration result separately. If startup stops after the columns commit, the constraint already protects new writes. Preserve the constraint comment. It identifies this migration on restart. Investigate the failure before restarting. The next migration run resumes validation. An unrelated column with the same name stops the migration. Downgrade refuses while any unfinished history record exists. Keep older writers stopped and follow the coordinated restore procedure if rollback is necessary.

## Enhanced Fluxer access

**Warning.** These are operator procedures for an approved maintenance window. They change Fluxer-side access. They are separate from normal application migrations.

- Provision a dedicated `bananafederation_bridge` login through the database administration system. Do not give it ownership, role escalation, schema creation, table mutation or other privileged memberships. Keep database credentials in a runtime secret. Separate this login from the offline maintenance owner.
- Review [fluxer-bridge.sql](../deploy/fluxer-bridge.sql). Run it as a trusted owner using `psql -X -f deploy/fluxer-bridge.sql` against the intended isolated Fluxer copy first. The script no longer provisions or rotates a password. It checks for broad write privileges and installs restricted functions in one transaction.
- Prepare an operator-reviewed `approved-targets.csv` in a private directory. Use the exact header below. Match each guild, channel or thread, current webhook and import evidence independently. Use an exact bot ID only for approved sync-created threads. Leave optional numeric columns empty for denied operations. Set a floor only from a verified oldest native copy. Do not grant a historical hook access to unrelated targets.

~~~csv
guild_id,channel_id,hook_id,rename,bot_id,oldest_bucket
~~~

**Warning.** [fluxer-scope.sql](../deploy/fluxer-scope.sql) replaces the entire grant list. Retain the prior reviewed manifest. Run `psql -X -f /absolute/path/to/deploy/fluxer-scope.sql` from the private directory using PostgreSQL 16 psql and an owner connection. The script checks the header and rejects empty or duplicate inputs. Revoke access through the administrative system in an emergency.

Verify the intended role cannot edit the allowlist or KV table. Check an authorized fixture and an unauthorized fixture per operation. Confirm actual row changes. An unmatched target can return zero changes even when the pass completes. Review grants again after new links, hook rotation and thread moves. Protect and back up the manifest. The grant is per target and hook. The current application still selects individual messages within that scope.

**Offline maintenance.** [History repair](design/history-rewrite.md) changes message IDs and references. Validate the exact Fluxer version, schema markers, triggers, KV layout and index semantics. The automated layout check covers columns, types, relation resolution and primary key. It cannot prove API compatibility. Stop all writers. Keep a network fence in place throughout. Session inspection is a point-in-time check. Plan without `--apply` first. Use a protected file manifest for thread moves. The bucket operation now requires `--buckets --apply`. Never reuse owner credentials in the running bridge. Verify API reads, replies, pins, search, attachments, edits and deletion rights in rehearsal before an independent production decision.

## Diagnostics

See [relay recovery](design/relay-catch-up.md), [metrics](../src/services/MetricsService.ts) and [status board](../src/guild-sync/statusBoard.ts). Restrict metrics and logs to operators.

### Readiness and degraded operation

**Warning.** The `BF_METRICS_PORT` listener has no authentication. Limit access to trusted scrapers and probes. Use GET or HEAD. Other methods return 405. Unknown paths return 404. Probes read local state without launching database queries or provider requests.

| Path | Meaning |
| --- | --- |
| `/livez` | 204 while the HTTP server can respond. A provider outage alone is no reason to restart the bridge. |
| `/readyz` | 204 when the base relay passes its checks. Expect 503 during initialization, add-on shutdown, gateway disconnects, Fluxer API blocks and failed or stale database checks. |
| `/metrics` | [Prometheus metrics](../src/services/MetricsService.ts) including `bananafederation_relay_ready`. Inspect optional features separately. |

[Sampling](../src/addons/runtime.ts) starts after initialization and repeats every 30 seconds. Only one sample runs at a time. [Database readiness](../src/services/RelayHealth.ts) checks access to `message_links` without modifying rows. PostgreSQL must be out of recovery with a writable transaction and INSERT and DELETE privileges. SQLite must have `query_only` off. Check `bananafederation_database_ready` and `bananafederation_database_success_timestamp_seconds`. A success at least 90 seconds old or in the future is invalid. These checks cannot prove disk writes, webhook permissions or complete delivery.

[Gateway checks](../src/services/HealthCheckService.ts) report `bananafederation_discord_up` and `bananafederation_fluxer_up` even without push URLs. Fluxer shard disconnects count until ready or resumed. A configured push URL also requires a successful provider check less than 90 seconds old. Monitor acknowledgement is independent. Pushes reject redirects, time out after five seconds and limit decoded responses to 16 KiB. Checks for the same client do not overlap. A self-hosted outage no longer triggers a public status-page request.

Check `bananafederation_addons_enabled` before interpreting `bananafederation_addons_database_ready` (startup migrations). `bananafederation_addons_degraded` can be 1 while the base is ready. Check for failed migrations, missing or failed modules, isolation failures, a live pause or unavailable samples. Inspect retained failures before resuming work.

[Recovery counts](../src/addons/db/health.ts) cover local tables with a three-second PostgreSQL statement timeout. `bananafederation_history_failed`, `bananafederation_archive_blocked` (failed or forbidden channels) and `bananafederation_archive_file_problems` (failed or gone files) contribute to degradation. `bananafederation_history_unfinished` and `bananafederation_thread_unfinished` can include sends still in progress. All five counts read -1 when disabled, unavailable or stale. `bananafederation_addons_sample_timestamp_seconds` retains the last successful sample time. Success timestamps start at zero.

Check `bananafederation_queue_enabled` and `bananafederation_channel_recovery_enabled` first. Compare `bananafederation_queue_sample_timestamp_seconds` with the drain cadence. `bananafederation_channel_recovery_sample_timestamp_seconds` records a scan result. Only a complete scan advances the corresponding success timestamp.

| Signal | First response |
| --- | --- |
| `bananafederation_channel_recovery_failures` positive | Check readiness, permissions, API block state, malformed results and database writes. Treat a failed read as unknown coverage. |
| `bananafederation_channel_recovery_pending` positive or stuck | Compare multiple passes. Inspect full pages and link limits. Check that the rolling age floor will not overtake a backlog. A value of -1 means unavailable. |
| `bananafederation_channel_recovery_success_timestamp_seconds` stale or zero | Check the worker, gateway bindings and configuration. Zero means no complete scan in this process. A complete scan can include queued work. |
| `bananafederation_queue_oldest_seconds` increasing or `bananafederation_queue_review` positive | Check receipts before attempting repairs. A receipt needs a mapping, not another send. Expired payloads require re-verification of the source and destination. Both gauges start at -1. |
| Archive backlog or low storage | Verify file volume, free-space reserve, failed downloads, blob hashes and reference counts. Preserve redactions on replay. |
| Structural drift or blocked access | Inspect the saved plan, snapshot age, effective roles, exclusions and authority. Pause apply on uncertain ownership. |

There is no generic safe replay button for ambiguous sends. Preserve the queue identifiers and compare against the platform and recorded mapping. Escalate unresolved discrepancies for an approved repair. Do not manually edit mapping tables.

### Example monitoring rules

The [six example warnings](examples/bananafederation.rules.yml) cover missing or unavailable relay targets, add-on degradation, outstanding delivery, stale queue samples, delayed work and incomplete recovery. They assume `job="bananafederation"` and `owner="bridge-operator"`. Adjust routing and thresholds to the actual scrape, drain and recovery intervals. The queue age warning allows two minutes of age plus one minute pending. Allow for evaluation and notification delay before the default five-minute payload expiry. An alert cannot guarantee recovery.

Run the [rule tests](examples/bananafederation.test.yml) from the repository root with the test image cached locally. These commands do not install rules.

~~~sh
timeout 30 docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules --entrypoint /bin/promtool prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996 check rules bananafederation.rules.yml
timeout 30 docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules --entrypoint /bin/promtool prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996 test rules bananafederation.test.yml
~~~

## Coordinated backup and restore

**Warning.** A clean archive can still be out of date. For zero loss, independently record the final sequence for every source and partition. Preserve a durable event log and all referenced bytes from the backup through the final write fence. Include edits, deletions, opt-outs and outstanding receipts. Keep capturing user activity during a relay pause or fence it at the source. Compare the restored state against the independent record. Stop on any gap, uncertain outcome or missing proof.

The current bridge cannot guarantee zero loss. [Catch-up](design/relay-catch-up.md) cannot reconstruct every missed event. [Queue review](../src/services/MessageQueueService.ts) can retain a marker without content. Retry bodies expire by default after five minutes. Failed record cleanup uses the longer of seven days and the queue TTL. Preserve the source independently. Never treat an empty queue as proof of completeness.

1. Choose recovery point and recovery time objectives. Record an owner and alert threshold for missed backups and overdue restore exercises.
2. Quiesce the bridge, archive workers and offline jobs. Coordinate Fluxer writers and object storage at the same recovery point. Capture consistent PostgreSQL backups including migration history, grant definitions and required recovery logs. For SQLite, use a stopped, consistent volume backup.
3. Capture archive files, self-hosted Fluxer objects and configuration references. Preserve the encryption and signing material through the secret management system. Record file counts, sizes, SHA-256 manifest, versions, approval scope and restore order.
4. Encrypt the backup. Replicate it off-host with independent access controls. Verify it from the recovery location. Record the recovery point, digest and age. An in-cluster snapshot alone leaves a shared failure domain.
5. Restore into isolated storage. Deny external writes. Restore roles and database state, then matching object and archive volumes. Restore the matching applications with disposable credentials. Compare row counts, primary keys, mappings, migrations, receipts and unresolved jobs. Verify every referenced blob by hash and detect missing or orphaned objects.
6. Reapply deletion and opt-out decisions newer than the backup before displaying content. Check representative conversations, native timestamps, replies, pins, thread owners and search through an isolated API. Record elapsed time, data loss window, deviations and pass criteria.
7. For rollback before any external writes, restore the matched image, database, SQL grants and files. For rollback after writes, keep both writers fenced. Preserve newer user activity and reconcile receipts and references first. Never run an old queue worker against unresolved new receipts. The down migrations refuse pending receipts or cleanup. Resume a single writer only after independent verification.

### Synthetic archive restore rehearsal

Use Linux, a local Docker daemon with bind mounts under `/tmp`, the cached [PostgreSQL fixture image](../test/rehearsal/archive-restore.sh), Bash, jq, age, age-keygen, tar, coreutils and ShellCheck. Install the project dependencies first. Run from the repository root.

~~~sh
corepack pnpm run build
shellcheck test/rehearsal/archive-restore.sh
timeout 180 bash test/rehearsal/archive-restore.sh
~~~

The [rehearsal](../test/rehearsal/archive-restore.sh) creates two disposable PostgreSQL clusters in sequence. They use Unix sockets with container networking disabled. It encrypts two database and file captures with a temporary test key. It stops the source before restoring. Use only the supplied [synthetic fixture](../test/rehearsal/archive.ts).

The final capture must match the independent digest of ordered archive rows, opt-outs and both migration ledgers. Check for five messages including one redaction, four stored references, three verified blobs and cursor 14. The older matched pair passes file verification but fails the final digest comparison. Mixed captures, missing files and same-size corruption must fail verification. This test excludes off-host recovery, real credentials and platform traffic.

## Historical archive reconciliation

**Warning.** This optional [archive operation](../src/archive/review.ts) changes the local archive even in read-only and dry-run modes. Confirmed removals can delete local messages and unshared file bytes. Rehearse on an isolated copy and preserve a coordinated recovery point before enabling it. Use the [offline integrity check](#archive-integrity-check) for inspection alone.

1. Verify the archive volume, the guild link, the Discord snapshot, channel exclusions and the bot's access to message history and message content. Use one archive writer.
2. Select up to 50 exact Discord channel or thread IDs in `BF_ARCHIVE_RECONCILE_CHANNELS`. Separate the IDs with commas or spaces. Empty or unset disables historical reconciliation. There is no wildcard. Selecting a parent does not select its threads.
3. Monitor the archive log for historical checks, confirmed removals and deferred checks. The worker handles one eligible page per pass after the ordinary walk. A busy archive can delay a sweep. Verify that the selected targets actually appear in the snapshot and have reached `current`. A missing, excluded, failed or forbidden target cannot be certified by an idle worker.
4. Compare the result with the independent source inventory and check the restored archive for outstanding file problems. A completed sweep means the worker reached its fixed upper ID. It cannot attest to events Discord never returned.
5. To stop further historical work, clear the list and restart the candidate under the normal change procedure. Existing checkpoints remain. Disabling a sweep cannot undo prior edits or removals.

**Scope.** [Snapshot selection](../src/archive/targets.ts) includes archived threads with a known parent even when the newest ID has not changed. Channel, thread and category exclusions take precedence. The worker reads Discord and updates local archive rows. It does not post, reopen threads, edit Discord or change Fluxer copies. The snapshot reader has [per-parent limits](../src/guild-sync/readers/discord.ts) and permissions can leave gaps. Channel registration and progress reads use 2,000-row batches and reject more than 100,000 targets per guild.

**Decision rules.** Each sweep fixes the upper ID at the ordinary walk's saved position. The worker merges at most 100 IDs in numeric order per page. It requests up to five missing messages individually. Only a [direct Discord HTTP 404 with Unknown Message](../src/archive/source.ts) confirms removal. A short or empty page, generic 404, inaccessible channel or malformed reply cannot authorize deletion. A conflict or apparent loss of all text and attachments without a new revision holds the checkpoint. Opt-outs and existing redactions take precedence. The worker registers missing file references for normal retries. It cannot restore unavailable source bytes or detect all damaged files by comparing messages.

**Timing.** Each review has a 20-second cooperative request budget within the archive pass. SDK queues, database locks and filesystem calls can extend elapsed time. Transient failures defer the next attempt by 1, 2, 4 or 8 minutes. Other failures, the fifth consecutive failure and completed sweeps defer another check for 24 hours. The next actual pass can run later. The regular walk, gateway updates and file retries have independent schedules. Attachment retries request a fresh URL after HTTP 403 or 404 and retain the five-failure ceiling.

**Schema and rollback.** Add-on migration [00019](../src/addons/db/migrations/00019-archive-review.ts) adds four progress fields to the archive channel table. The add-on migrator runs even when the review list is empty if add-ons are enabled. Allow for the PostgreSQL table lock. The review checkpoint commits with the local message and file references. File removal follows commit. Rolling the migration back discards sweep progress. It preserves the ordinary cursor and the archive as it stands at rollback. Use the coordinated restore procedure for recovery of earlier data. Reapply current deletion and opt-out decisions before displaying any restored content.

## Archive integrity check

**Warning.** Use an isolated, immutable restore of the BananaFederation PostgreSQL database and its matching archive volume. Stop all writers before taking the pair. Concurrent changes can invalidate counts. Keep the original backup intact. The command reads private data and may scan every message and file.

1. Mount the restored archive read-only. Set `BF_ARCHIVE_DIR` to the absolute directory containing `files/`. Use real directories throughout the path.
2. Supply `BF_DB_DIALECT=postgres`, `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` for a read-only role on the restored BananaFederation database. Set `BF_DB_PORT` if it differs from 5432. Use a clean environment without bot tokens.
3. Run `node dist/archive/verifyCli.js` from the matching build. Save the JSON report and exit status. The [inspector](../src/archive/verifyCli.ts) does not start the bot, migrate tables, delete files or repair data.
4. Compare the message, stored reference and distinct blob counts with the backup inventory. An empty database and empty volume can agree. Check the independent backup manifest and recovery point.
5. Investigate all findings before release. Keep any restored personal data fenced until opt-outs and deletion decisions are current.

| Exit | Meaning |
| --- | --- |
| 0 | All checks passed within the requested scope. |
| 1 | Inspection incomplete. Check settings, schema, access, timeouts and snapshot stability. |
| 2 | Inspection completed with findings. Pending, failed or unavailable files also produce this result. |

The [catalog check](../src/archive/auditStore.ts) counts incomplete files, invalid metadata, opt-out conflicts, missing references, stale attachments and conflicting attachment sizes. The [file check](../src/archive/verify.ts) compares stored sizes and SHA-256 digests with regular files under `files/ab/<digest>`. Multiple references can share one blob. Shared stickers can survive deletion of their original message. Unexpected entries, unsafe sizes and unreferenced files require review. Never delete a file solely because of a report.

Use `node dist/archive/verifyCli.js --prefix ab` for one lowercase hexadecimal shard. Only the blob totals and disk scan narrow to that shard. Message and file row checks still cover the database. A single shard cannot establish a full restore. Each query has a 30-second statement timeout and 5-second lock timeout. The scan checks a 24-hour deadline between operations and allows 10 minutes per file, 1 GiB per blob and one million entries per directory. Blocked filesystem calls can exceed these deadlines.

**Writer requirements.** Allow one trusted writer on a private volume. Protect its parent directories from concurrent modification. The writer rejects redirected directories and serializes operations per digest within one process. Page reads and observed edits or deletions queue per channel. A page or observed edit updates message and file rows in one transaction. Downloads can finish later. Cleanup runs after commit. A crash can leave orphaned bytes. A malformed page holds the cursor. Check failed channels and retry queues separately. This inspection cannot identify Discord messages or events absent from both copies, audit backup retention, or validate member snapshots, temporary files or Fluxer objects.

## Verification

**Warning.** Use an empty, disposable PostgreSQL cluster. The integration suite drops named databases and creates roles. It can report skipped tests if the URL is missing.

The [history rehearsal](../test/integration/history-rehearsal.ts) runs with 100 synthetic records in the integration suite. For a larger rehearsal, set `BF_TEST_POSTGRES_URL` to the disposable cluster. Run the following command without another integration suite using that cluster.

~~~sh
BF_TEST_HISTORY_SCALE=1 timeout 120 node --import tsx --test --test-name-pattern='upgrades populated' test/integration/history-resolution.test.ts
~~~

The larger test seeds 500,000 deliveries at migration 00019 and checks the upgrade, a second startup, delivery IDs, hashes, review and confirmation. `exclusiveUpperMs` spans the first table alteration through commit acknowledgement. It includes client overhead and any lock wait. `migrationMs` also includes validation and migration bookkeeping. Provider responses are simulated. Measure storage latency, concurrent writes and actual gateway behavior separately.

Run the [local checks](../README.md#local-development). Run `corepack pnpm run test:integration` with `BF_TEST_POSTGRES_URL` set only for this command. Require zero skipped tests. Run `corepack pnpm audit` and `git diff --check`. Build the image from a clean source context. Load SQLite under the runtime user with networking disabled. Run initialization twice on temporary storage. A local synthetic restore checks the procedure. It cannot establish off-host availability, real platform behavior or the recovery time of a live installation.

# Operating BananaFederation

This runbook describes the pre-release code. Use fresh storage and dedicated bots in private test servers. Keep one active bridge process. Do not promote an image until the restore exercise and permission checks below pass.

## Write boundaries

| Writer | Scope and controls |
| --- | --- |
| [Base relay](../src/main.ts) | Gateway traffic, commands, webhook creation and delivery, message links, queue, channel recovery, health and dashboard are independent of add-on mode. Stopping add-ons does not stop these writers. |
| [Structure](../src/modules/guild-sync/cycle.ts) | Discord-led structural apply requires process permission and a guild decision. Review adoption, exclusions, privileged roles, effective visibility, overwrites and destructive plans. [Thread settings](design/two-way-thread-settings.md) have a two-sided policy. |
| [Thread relay](../src/modules/threads/threadRelay.ts), [pins and reactions](../src/modules/relay) | Can write in dry-run. Read-only stops this add-on relay. The bot represents a reaction, not each participant. |
| [History](../src/modules/history/module.ts) | Import and mirror writes require eligible direction and apply. Inspect opt-outs, mention rendering, archived thread state, failures and exclusions. A failure after reopening a thread requires a state check. |
| [Identity](../src/modules/identity) | DM linking can store associations. Membership and moderation writes require eligible scope. Check mapped destination roles and privileged overwrites against fresh snapshots. Removing a link creates cleanup obligations for the guild links present at unlink. Check unresolved cleanup before decommissioning. |
| [Archive](../src/modules/archive) | Reads Discord and persists local data even outside apply. Contains personal data, including metadata after text redaction. Protect the file volume and database together. Verify deletions, opt-outs, shared content and retention in backups. |
| [Name maintenance](../src/modules/name-sync/module.ts) | Apply-only maintenance on Discord-led links. Uses scoped SQL functions for names, bot thread ownership and search floors. Recent copies can also get a flags-only webhook edit. This does not transfer real-user authorship. |
| [Offline CLI](../src/tools/historyRewrite.ts) | Independent privileged process. The add-on kill switch does not govern it. Use only with separate authorization and an isolated rehearsal. |

**Warning.** Dry-run, read-only and disabled add-ons are insufficient as an air gap. Deny gateway, webhook and external database egress before starting any restore or staging copy. Never mount production credentials into a test.

## Candidate upgrade

**Warning.** This procedure applies only to BananaFederation installations. Do not attach another application’s database, queue, webhooks, bot accounts or volumes. There is no in-place upgrade or automatic import.

1. Record the running source revision, image digest, configuration references, database versions, schema versions, archive mount, ownership and size. Capture unresolved work and webhook bindings. Do not copy token values into a report.
2. Prepare the coordinated recovery point below. Verify it in isolation. Schedule an outage if a consistent snapshot cannot be taken online.
3. Build from reviewed source with Node 24 and pnpm 10.27.0. Pin the resulting image digest. The runtime uses UID/GID 1000. Verify write access to `/config` and the configured archive directory with an isolated volume. Preserve existing volume ownership until a migration is approved.
4. Confirm sufficient storage, PostgreSQL reachability, statement duration and concurrent connection capacity. The application database uses 10-second connect and lock timeouts and a 60-second statement timeout. Time large migrations in rehearsal. Stop on a timeout.
5. Run the [queue preflight](#queue-inspection) on the restored copy. Resolve duplicate groups before migration. Review any remaining legacy entries for possible prior delivery. Check [unfinished history imports](#unconfirmed-history-delivery) before starting or reverting a writer. Fence the old writer. Keep the prior image, SQL definitions, grants, database and files. Check that no second replica or scheduled maintenance writer can start.
6. If using name maintenance, stage its matching [SQL and scope](#enhanced-fluxer-access) first. The previous unscoped signatures are removed. Leave this add-on disabled until grants and negative tests are complete.
7. Test one candidate with disposable inputs. [Base migration 00003](../src/core/db/migrations/00003-relay-recovery.ts) adds delivery reservations, receipts, retry timing, a unique source index and directional checkpoints. [Add-on migration 00017](../src/core/db/moduleMigrations/00017-identity-cleanup.ts) adds durable unlink cleanup on PostgreSQL. [Add-on migration 00018](../src/core/db/moduleMigrations/00018-thread-recovery.ts) adds thread checkpoints and reservations. Add-on migration [00019](../src/core/db/moduleMigrations/00019-archive-review.ts) adds archive review checkpoints. [00020](#unconfirmed-history-delivery) adds history attempt and outcome columns. [00021-ownership](../src/core/db/moduleMigrations/00021-ownership.ts) adds ownership jobs and the copy ledger even when message ownership is off. Review the [first scan](design/relay-catch-up.md#thread-and-forum-recovery) before allowing a candidate to send. Both runners execute on startup when applicable.
8. Verify a second startup, no pending migrations, dashboard authentication, privately scoped metrics, both gateways and a private channel canary. Check create, reply, attachment, edit, delete, reconnect and a real permission denial. Review the configured catch-up window before allowing any historical send.
9. Re-enable approved capabilities one at a time. Stop on unexplained access changes, missing receipts, repeated reconnects, duplicate copies, migration failures or missing archive bytes. Reconcile before resuming.

### Message link index

[Base migration 00004](../src/core/db/migrations/00004-message-link-channel-index.ts) indexes `message_links."channelLinkId"` for channel removal.
The base runner leaves transaction control to each migration.
This migration builds the index [concurrently](https://www.postgresql.org/docs/16/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY) so writes can continue during both scans.
**Warning.** Do not run a backup or hold an open transaction in the bridge database during the first startup after upgrade.
The build can wait for older transactions. The [10-second lock timeout and 60-second statement timeout](../src/core/db/sequelize.ts) both apply.

1. Rehearse the build on a restored copy.
2. Let active backups and long-running transactions finish before startup.
3. Start one bridge instance. Check for `Database migrations up to date.`

A failed build stops startup. The migration tries to remove any invalid remnant immediately.
A backup in progress can also block automatic cleanup. After the backup ends, the next startup removes the matching invalid index and retries the build.
For a lock timeout, wait for the blocking transaction to finish. For a statement timeout, check table size and build duration before retrying. The same 60-second limit applies on every startup.
If startup fails again, check for blockers and review build duration before restarting.
A valid matching index stays in place. A conflicting definition stops startup for operator review.
Downgrade drops the index concurrently and preserves message links.

## Queue inspection

**Warning.** Queue identifiers can identify private messages. Keep output private. Inspect a fenced snapshot for a consistent list. An in-flight send and an interrupted send can look identical. Do not requeue or delete an unknown entry. Do not disable the queue or downgrade while unresolved work remains.

The [inspection CLI](../src/tools/queueReview.ts) opens only the BananaFederation database. It runs no migrations or clients. It reads the exported environment directly. It needs no bot tokens. Use a read-only PostgreSQL account.

- Set `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` or `BF_DB_PASS`. Omit `BF_DB_PORT` to use 5432. If set, use a decimal integer from 1 to 65535. The session requests read-only transactions.
- Before migration run `node dist/tools/queueReview.js --preflight`. Check total entries and duplicate groups by direction and source ID. Exit 2 means conflicts. The unique index refuses these rows. Preserve both records for investigation. Exit 1 means inspection failed. Exit 0 describes uniqueness only.
- After migration run `node dist/tools/queueReview.js`. Read up to 100 entries per call. Continue with `--after UUID` using the returned `next` until null. The [projection](../src/modules/relay/queueReview.ts) excludes payloads, arbitrary errors and credentials. Missing or malformed message IDs appear as null.

| State | Operator action |
| --- | --- |
| `pending` | Check throttling, database access and the retry window. A drain can still send. |
| `in_flight` | A send is in progress or was interrupted. The next eligible drain retries an interrupted send without a link or receipt. A duplicate is possible. |
| `receipt` | Verify the destination ID and mapping. The worker can retry linking until the attempt cap. Preserve a conflict for repair. |
| `terminal` | Review expiry, rejection or failed edits. Verify the source and destination before planning a repair. |

For PostgreSQL after add-on migration 00018, run `node dist/tools/queueReview.js --threads`. Continue with `--threads --after UUID`. Inspect both thread IDs, side, source ID and any destination receipt. An `unknown` row has no recorded receipt. A send may still be active. The next attempt can immediately reclaim a reservation from the previous writer. A reservation left by failed cleanup in the current process must be older than five minutes. A `receipt` row can finish linking under the same mapping without sending again. Any remaining row blocks migration rollback.

The CLI cannot authorize or apply repairs. See [channel delivery](design/relay-catch-up.md#channel-delivery) for scope and retention.

## History import results

On each apply pass, the [history store](../src/modules/history/store.ts) closes up to 100 failed thread jobs per link. The job must have a Fluxer ID, `failingId = target` and the exact error `Unknown Channel`. The latest Discord snapshot must omit the thread and show no public or private thread listing gap for its parent. With an unknown parent, any gap blocks closure. An active guild-sync mapping also blocks closure. Without a snapshot the importer waits.

The job becomes `done` with the note `closed: the thread no longer exists`. It leaves the failed count and the retry queue. Guild-sync can still reset a job when it restores a copy. Other failures retain their usual retry behavior.

Migration [00023](../src/core/db/moduleMigrations/00023-history-results.ts) records up to 100 recent skips per job. Earlier lost reasons cannot be reconstructed. A streak reversal removes its records. When guild-sync resets a job, it clears that job’s skip records in the same transaction. There is no history status command. To inspect the latest skips with read-only access to the bridge database, run

```sql
SELECT j."guildLinkId", s."jobId", s."discordMessageId", s."skippedAt", s.reason
FROM addon_history_skips s JOIN addon_history_jobs j ON j.id = s."jobId"
ORDER BY s."skippedAt" DESC LIMIT 20;
```

The admin channel receives a completion notice when the copied, skipped, failed or closed count changes. The first completed pass after upgrade can repeat a previous result once. Earlier versions kept no delivery record. A crash or database failure after Discord accepts a notice but before the bridge saves its key can also repeat it. The importer retries failed notices on later passes and logs one warning per link and result per process. Downgrading migration 00023 drops skip details and saved notice keys.

## Unconfirmed history delivery

The [importer](../src/modules/history/importer.ts) retries automatically after a timeout or server error. Before resending, it checks up to 100 recent messages in the destination channel or thread. It adopts an unclaimed copy from the same webhook with matching text. When the reservation time is available, the importer ignores posts more than three minutes older than the reservation. This check also applies to records without a text hash. A failed lookup leaves the reservation for another pass.

**Warning.** Identical posts can match the wrong copy. The importer sends the message again if the copy arrives after the check or falls outside the 100 most recent destination messages. It also resends a message with an oversized attachment when the send outcome is unknown. `!b sync history retry` restarts all failed history jobs on the link, including jobs with unfinished sends.

[Add-on migration 00020](../src/core/db/moduleMigrations/00020-history-outcomes.ts) runs at add-on startup. It adds nullable attempt and outcome fields. It uses the existing delivery ID index. The [two-stage constraint check](https://www.postgresql.org/docs/16/sql-altertable.html) releases the exclusive table lock before validating existing rows. Rehearse the lock wait and validation scan on a restored snapshot. It supplies no evidence for older sends.

**Warning.** A failed add-on migration [leaves the base relay running](../src/core/db/moduleMigrator.ts). Check the add-on migration result separately. If startup stops after the columns commit, the constraint already protects new writes. Preserve the constraint comment. It identifies this migration on restart. Investigate the failure before restarting. The next migration run resumes validation. An unrelated column with the same name stops the migration. Downgrade refuses while any unfinished history record exists. Keep older writers stopped and follow the coordinated restore procedure if rollback is necessary.

## Enhanced Fluxer access

**Warning.** These are operator procedures for an approved maintenance window. They change Fluxer-side access. They are separate from normal application migrations.
Installer version 3 grants five functions by default. Omitting `-v webhook_rotation=on` removes [rotation](#rotate-a-fluxer-webhook-token). Each run without `-v message_ownership=on` removes both ownership functions for **all registered guilds**. Read the [ownership warning](#message-ownership) before opting in. Use the same option on every run to retain access.

1. Create a dedicated unprivileged `bananafederation_bridge` login. Give it no table access, ownership or role memberships. Keep its password in a runtime secret.
2. Extract the installer into a private directory on the Docker host. The SQL must come from the same image that will run. Replace `<new-image>` with its immutable digest or local image ID. Stop if either command fails.

   ~~~sh
   sql_dir=$(mktemp -d)
   docker run --rm --network none --entrypoint cat <new-image> /app/deploy/fluxer-bridge.sql > "$sql_dir/fluxer-bridge.sql"
   ~~~

   Alternatively, set `sql_dir` to the absolute path of `deploy/` in a clean checkout of the exact commit used to build the image.

3. In the same shell, as the Fluxer owner, run [fluxer-bridge.sql](../deploy/fluxer-bridge.sql) once per linked guild against the Fluxer database. Replace the example IDs below. Find the guild's `id` in Fluxer's `GET /users/@me/guilds` response. Use the `id` from `GET /users/@me` authenticated as the bridge bot for `bot_id`.

~~~sh
psql -X -v guild_id=111111 -v bot_id=222222 -f "$sql_dir/fluxer-bridge.sql"
~~~

Inside a registered guild the bridge role can change the display name of any webhook-authored message without a user author, give webhook-owned threads to the registered bot and lower a channel's search floor.

Rerunning updates that guild's bot and preserves other guilds. New channels, threads and hooks need no registration. Name sync skips unregistered guilds and retries automatically. After restoring Fluxer's database from a dump, rerun the script for each linked guild and restart the bridge.

### Name sync storage checks

Check the `[name-sync]` logs. A failed check blocks renames, thread transfers and bucket updates. The relay and other modules continue. If the Fluxer database is down at startup, name sync still starts and schedules retries. The bridge logs each cause once until recovery. Database failures include the SQLSTATE or network error code when available. It checks at startup, after two minutes and then every minute while blocked. A successful check resumes work automatically.

| Log text | Operator action |
| --- | --- |
| `Fluxer installer version unknown (storage_contract missing)`, an invalid response or an older version than required | Re-run `deploy/fluxer-bridge.sql` from this release as the Fluxer owner with the correct login, guild and bot. Keep the bridge login unprivileged. |
| `Fluxer's storage changed` | Review the named missing or extra column, type or primary key against the [contract](../src/modules/fluxer-db/contract.ts). Use a compatible bridge release before writing. Do not alter Fluxer's tables to bypass the check. |
| `Fluxer database check failed` | Check availability, login settings and function permissions. Restore connectivity or the scoped grants. |
| `Fluxer storage check passed` | Initial success or recovery. Check the guild registration if work still skips a link. |
| `Skipping Fluxer guild` | Register that guild and bot with the installer. Other authorized links continue. |
| `Skipping link` with an invalid guild ID | Correct the link’s Fluxer guild ID. |

The check compares catalog metadata and, for ownership, the installer’s declared key and field lists. It cannot inspect actual JSON semantics. Review logical keys, JSON fields and bucket rules separately on Fluxer upgrades.

**Offline maintenance.** With `--threads`, both modes count valid plans as `movable`. Only completed moves count as `moved`. A write failure can make these totals differ on apply. The tool moves each user’s channel override to the new thread ID. A conflicting override blocks that thread. Both modes log skipped IDs and count reasons. Apply continues after thread data errors and exits 1 after the summary if any thread failed. Connection loss, timeouts and authentication failures stop the run immediately with `stopped` set to true and exit status 1. Check `OLD_THREAD_IDS` for completed moves. Fluxer and the bridge commit separately. After a connection failure during either commit, the tool checks the affected database once on a fresh connection. A confirmed Fluxer commit counts as moved. The tool only reverses a recorded bridge move when Fluxer rolled back. A failed reversal emits `THREAD_REVERSAL_FAILED` and increments `reversalFailures`. [Check both databases](#thread_move_uncertain) before retrying.

[History repair](design/history-rewrite.md) changes message IDs and references. Validate the exact Fluxer version, schema markers, triggers, KV layout and index semantics. The automated layout check covers columns, types, relation resolution and primary key. It cannot prove API compatibility. Stop all writers. Keep a network fence in place throughout. Session inspection is a point-in-time check. Plan without `--apply` first. Use a protected file manifest for thread moves. The bucket operation now requires `--buckets --apply`. Never reuse owner credentials in the running bridge. Verify API reads, replies, pins, search, attachments, edits and deletion rights in rehearsal before an independent production decision.

### THREAD_MOVE_UNCERTAIN

**Warning.** Keep both services stopped and all writers fenced. Wait for the failed sessions to finish. Never reverse a move based on a log line alone.

`THREAD_MOVE_UNCERTAIN old=<id> new=<id>` means the connection failed during commit and one fresh read could not establish the result. The tool leaves the records alone, increments `uncertain`, stops and exits 1. Use the same checks after `THREAD_REVERSAL_FAILED`. A reversal can itself lose its acknowledgement.

1. Set the psql variables `old` and `new` to the logged IDs in each session. Set `link` to the verified guild link UUID on the bridge.
2. On Fluxer, run this read-only query. Planning uses the same `thread_state` rows in `public.fluxer_kv` (`threadFluxer.threadIds`, Fluxer `Tables.ts` symbol `ThreadState`).

   ```sql
   SELECT row_data->'thread_id'->>'value' AS id
   FROM public.fluxer_kv
   WHERE table_name = 'thread_state'
     AND row_data->'thread_id'->>'value' IN (:'old', :'new');
   ```

3. On the bridge, read the mapping for the Discord thread.

   ```sql
   SELECT id, "fluxerId" AS id_in_fluxer
   FROM public.addon_object_map
   WHERE kind = 'thread' AND state = 'active' AND "createdBySync"
     AND "guildLinkId" = :'link' AND "discordId" = :'new';
   ```

4. Require exactly one row from each query. Check the affected messages against the pre-run inventory. Use the following decision table only if the message IDs agree with each side’s mapping.

| Fluxer | Bridge | Action |
| --- | --- | --- |
| New | New | Both databases moved. No action. |
| Old | Old | Neither side needs repair. Preview again after restoring connectivity. |
| Old | New | [Reverse the bridge record](#reverse-a-thread-move). |
| New | Old | Preserve Fluxer’s committed move. Recover the matching bridge state from a verified post-move copy or use [coordinated recovery](#coordinated-backup-and-restore). |

For missing, duplicate, unreadable or inconsistent results, keep writers stopped. Resolve access problems and repeat the checks. Use coordinated recovery if the mismatch remains.

### Reverse a thread move

**Warning.** This procedure writes only to the bridge. Use it only after [the checks above](#thread_move_uncertain) confirm Fluxer kept the old ID and the bridge has the new ID. Capture a recovery point first. The SQL assumes read-only copies of the pre-run bridge tables in a separate `pre_move` schema. Never substitute the live tables for those copies.

1. Identify the affected primary keys and expected counts from the pre-run copy. Verify the same `old`, `new` and `link` variables. Start one transaction in the bridge database.

   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '5s';
   SET LOCAL statement_timeout = '5min';
   ```

2. Restore the mapping and related thread IDs by primary key. Require exactly one mapping. Roll back immediately if any count differs from the inventory.

   ```sql
   UPDATE public.addon_object_map AS m SET "fluxerId" = b."fluxerId"
   FROM pre_move.addon_object_map AS b
   WHERE m.id = b.id AND b."fluxerId" = :'old' AND m."fluxerId" = :'new'
     AND m."guildLinkId" = :'link' AND m."discordId" = :'new'
     AND m.kind = 'thread' AND m.state = 'active' AND m."createdBySync"
   RETURNING m.id;

   UPDATE public.addon_history_jobs AS j SET "fluxerId" = b."fluxerId"
   FROM pre_move.addon_history_jobs AS b
   WHERE j.id = b.id AND b."fluxerId" = :'old' AND j."fluxerId" = :'new'
   RETURNING j.id;

   UPDATE public.addon_thread_messages AS t SET "fluxerThreadId" = b."fluxerThreadId"
   FROM pre_move.addon_thread_messages AS b
   WHERE t.id = b.id AND b."fluxerThreadId" = :'old' AND t."fluxerThreadId" = :'new'
   RETURNING t.id;
   ```

3. Restore message IDs and metadata from the same backup. Leave invalidated Fluxer snapshots cleared.

   ```sql
   UPDATE public.addon_history_messages AS h
   SET "fluxerTargetId" = b."fluxerTargetId",
       "fluxerMessageId" = b."fluxerMessageId",
       "formerFluxerMessageId" = b."formerFluxerMessageId",
       native = b.native, "nativeReply" = b."nativeReply", "contentHash" = b."contentHash"
   FROM pre_move.addon_history_messages AS b
   WHERE h."discordMessageId" = b."discordMessageId"
     AND b."fluxerTargetId" = :'old' AND h."fluxerTargetId" = :'new'
   RETURNING h."discordMessageId", h."fluxerTargetId", h."fluxerMessageId";
   ```

4. Compare all returned IDs and counts with the inventory. Run `ROLLBACK;` on any mismatch. Run `COMMIT;` only if every check passes.
5. Repeat both read-only checks. Preview with `--threads` before retrying.

## Rotate a Fluxer webhook token

**Warning.** Keep BananaFederation stopped until both databases agree. Disable automatic restarts during maintenance.
Confirm the process or container is stopped. The tool checks other database sessions once as a second line of defence.
An idle bridge can have zero open connections. A running bridge can keep using the old token from memory.
Relays to that channel then fail until restart. The new credential remains stored.
Do not edit bridge webhooks in Fluxer during rotation. A concurrent save can recreate the old key, even after the last check.
Anyone with Manage Webhooks in the server can read the replacement token through Fluxer. Review those permissions first.
Protect backups and logs. Disable database parameter logging, debug tracing and webhook URL logging at the API and reverse proxy.
The HTTP checks send credentials in the path. HTTPS is required for `--check-api`. An HTTP endpoint returns `https_required`.

This procedure keeps the webhook ID and its control over earlier copies. Discord webhooks cannot rotate in place.
Rotation covers channel links and history-import webhooks. It skips Discord.
Each selected Fluxer webhook rotates once. The tool checks every reference across both stores, including references outside the selection.
It updates all matching links and jobs in one bridge transaction. Without history tables, it processes links alone.
Use a release that has already applied bridge migration `00005-webhook-token-pending.js`.
Take a [coordinated backup](#coordinated-backup-and-restore).

1. As Fluxer owner, follow [enhanced Fluxer access](#enhanced-fluxer-access) with installer 3.
   Add `-v webhook_rotation=on` before `-f`. Retain `-v message_ownership=on` on **every** installer run if ownership is enabled.
   Each option applies to all registered guilds. Omission withdraws that capability. Only lowercase `on` is valid.
2. Stop the bridge with `docker compose stop bananafederation`. Check `docker compose ps` to confirm the container stopped. Close other clients on its database.
3. Run the compiled tool with the normal `BF_DB_*` settings and the dedicated **bridge login** in `BF_FLUXER_DB_*`.
   Never use the Fluxer owner login for the tool. Set `BF_FLUXER_API_URL` or use `BF_FLUXER_BASE_URL` with its derived `/api` path.
   Use exactly one selector. Replace the sample ID below.

   | Selector | Scope |
   | --- | --- |
   | `--webhook <id>` | One webhook in either store, including an import-only webhook. |
   | `--link <uuid>` | The webhook of that channel link. |
   | `--fluxer-channel <id>` | Link webhooks matching `channel_links."fluxerChannelId"` and import webhooks matching `addon_history_jobs."fluxerId"`. Archive thread IDs do not select the parent job. |
   | `--all` | All distinct webhook IDs. |

   `--fluxer-channel` matches a history job by its current target channel, which can differ from the channel its import webhook was created on; `--webhook` and `--all` are exact.

   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --webhook 333333
   ~~~

4. Review the JSON lines. Preview, apply and recovery each print one summary line before any webhook results. Recovery selects only IDs with a rotation row. The summary counts distinct selected IDs (`webhooks`), IDs used by history (`history`), links (`links`), links sharing an ID with another link (`sharedLinks`), malformed credentials (`invalid`), pending rotations (`pending`) and disagreements (`conflicts`).
   For `credential_conflict`, reconcile the stored credentials and guild references privately before retrying.
   Resolve pending writes before applying. Investigate invalid credentials separately.
5. Apply the same selection with HTTP verification.

   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --webhook 333333 --apply --check-api
   ~~~

6. After an interruption or uncertain result, run recovery while the bridge remains stopped.

   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --all --recover
   ~~~

   **Recovery writes immediately.** It reads `fluxer_webhook_rotations` and probes pending IDs on a fresh connection.
   Apply holds the webhook advisory lock from before staging through Fluxer commit.
   Recovery takes the same lock through the probe and any cleanup. A three-second lock timeout returns `55P03` and leaves recovery uncertain with the pending row intact.
   It promotes the pending token if Fluxer accepts it or clears it if Fluxer still has the stored token.
   It preserves unresolved pairs. Never drop the rotation table while recovery is outstanding.
   Repeat the preview for all links. Confirm zero pending rotations and investigate each refusal.
7. As Fluxer owner, repeat the installer without `webhook_rotation` to remove access. Preserve the ownership option if needed.
8. After resolving failures, run `docker compose start bananafederation`. Startup loads the current credentials.

Each webhook line includes `webhook`, `storage` (link, history, both or an orphaned pending row), reference counts (`links`, `jobs`), a representative `link` and `channel`, and `outcome`.
Failures include a fixed reason or SQLSTATE. A failed capability check provides an `action`.
Review every line before retrying.

| Exit code | Meaning |
| --- | --- |
| 0 | Success, including an empty `--all` selection. |
| 1 | Setup, connection or session check failed before processing. |
| 2 | An explicit selector matched zero eligible webhooks, or a webhook was refused, failed a check or has an uncertain result. Check the summary and selector first. |

| Outcome | Meaning and action |
| --- | --- |
| `would_rotate` | The stored token matched. Preview changed nothing. |
| `rotated` | Both databases have the new token. With `--check-api`, old and random requests received matching rejection statuses and the new request returned 200 with the same ID. |
| `refused` | Check the selector, format, pending state and installer grants. For `rotation_unavailable`, check the layout and reinstall with `-v webhook_rotation=on`. |
| `cleared` | The old token remains. Resolve any reported failure before retrying. |
| `uncertain` | Check connectivity and run recovery. A failure before staging needs no reversal. |
| `unconfirmed` | The bridge promoted the token but the final probe failed. Repeat the preview before starting. |
| `old_key_returned` | The last probe found multiple keys. Follow the duplicate procedure below. |
| `api_failed` | The write stands. Check API routing, rate limits and credential status. The tool never rolls back an HTTP failure. Use `--check-api` only with `--apply`. |

Read the reason with the outcome. A failure after promotion does not undo the write.

| Code | Meaning | What to do |
| --- | --- | --- |
| `configuration_or_connection` | Arguments, settings or connection handling failed. | Check flags, database settings and the dedicated login. Disable debug logging. |
| `https_required` | The API URL uses HTTP. | Configure an HTTPS API endpoint. |
| `other_sessions` | Other bridge database sessions exist. | Stop the bridge and close other clients. |
| `database_failure` | A database step failed outside individual webhook processing. | Check connectivity, migration 00005 and grants. Recover pending writes. |
| `rotation_unavailable` | The role, installer or storage layout failed the capability check. | Check compatibility and grants. Repeat installer 3 with `-v webhook_rotation=on`. |
| `credential_conflict` | References disagree on token or guild. | Reconcile references privately before retrying. |
| `missing_guild` | No guild resolved for the webhook. | Check guild links and orphaned rotation rows. Restore the correct association. |
| `invalid_token` | The stored token is missing or malformed. | Verify the credential privately against a trusted backup. |
| `pending` | An unfinished rotation exists. | Run `--recover` before applying again. |
| `invalid_candidate` | The replacement is malformed or equals the current token. | Check pending data privately or investigate token generation. Preserve pending rows. |
| `unexpected_probe` | The probe returned an unexpected state. | Check installer compatibility and pending state. Recover outstanding writes and repeat preview. |
| `unexpected_apply` | Apply returned a preview result. | Verify the installed function and preview again. |
| `connection_lost` | Apply failed without a usable database code. | Check connectivity and confirm the recovery outcome before retrying. |
| `operation_failed` | A webhook operation failed without a usable code. | Check for concurrent bridge changes. Recover pending writes. |
| `probe_failed` | The final database check failed after promotion. | Restore connectivity and repeat preview before restart. |
| `verification_failed` | HTTP verification failed after promotion. | Check routing, rate limits and old-token rejection privately. |
| `BF010` | Missing webhook, token mismatch or failed ownership or storage guard. | Verify registration, bot, channel, webhook ownership and stored credential. |
| `BF011` | Ambiguous webhook or key collision. | Follow the duplicate procedure below. |
| `55P03` | A lock was unavailable. | Resolve contention and recover any pending rotation. |
| `23502` | A required value was null. | Check required fields and schema compatibility. |
| `23503` | A foreign key failed. | Check referenced records. |
| `23505` | A unique key collided. | Investigate duplicate records privately. |
| `23514` | A check constraint failed. | Verify stored values against the schema. |
| `23P01` | An exclusion constraint failed. | Resolve conflicting records. |
| `P0001` | The function rejected the request. | Check arguments and guild registration. |
| `40001` | Concurrent transactions prevented serialization. | Stop competing writes and recover pending work before retrying. |
| `40P01` | PostgreSQL detected a deadlock. | Remove competing writers and check pending state. |
| `42501` | The role lacks permission. | Verify bridge login and installer grants. |
| `42883` | The requested function signature is absent. | Verify installer version and enable rotation. |
| Other five-character codes | The database or driver supplied another code. | Check the code in the database or driver documentation. Resolve the cause and recover pending writes. |

For **`BF011` at any step**, keep the bridge stopped. Stop Fluxer writes.
Have the Fluxer owner back up both databases and reconcile the duplicate webhook rows privately.
Retain only the validated replacement row matching the bridge's pending or promoted credential.
Never print row keys or tokens. If the intended row is unclear, restore a consistent backup.
Resume Fluxer, recover pending links and repeat the preview. Verify revocation before reopening access.

## Diagnostics

See [relay recovery](design/relay-catch-up.md), [metrics](../src/core/health/MetricsService.ts) and [status board](../src/modules/guild-sync/statusBoard.ts). Restrict metrics and logs to operators.

### Readiness and degraded operation

**Warning.** The `BF_METRICS_PORT` listener has no authentication. Limit access to trusted scrapers and probes. Use GET or HEAD. Other methods return 405. Unknown paths return 404. Probes read local state without launching database queries or provider requests.

| Path | Meaning |
| --- | --- |
| `/livez` | 204 while the HTTP server can respond. A provider outage alone is no reason to restart the bridge. |
| `/readyz` | 204 when the base relay passes its checks. Expect 503 during initialization, add-on shutdown, gateway disconnects, Fluxer API blocks and failed or stale database checks. |
| `/metrics` | [Prometheus metrics](../src/core/health/MetricsService.ts) including `bananafederation_relay_ready`. Inspect optional features separately. |

With `BF_RELAY_TYPING=true`, `bananafederation_typing_sent_total` counts successful sends and `bananafederation_typing_throttled_total` counts events skipped by the throttle. Each counter appears after its first occurrence and groups results by direction. A new link can take up to 30 seconds to relay typing if the bridge recently found no link. Delivery of typing events to bots has not been verified against a live Fluxer server.

[Sampling](../src/wiring/moduleRuntime.ts) starts after initialization and repeats every 30 seconds. Only one sample runs at a time. [Database readiness](../src/core/health/RelayHealth.ts) checks access to `message_links` without modifying rows. PostgreSQL must be out of recovery with a writable transaction and INSERT and DELETE privileges. Check `bananafederation_database_ready` and `bananafederation_database_success_timestamp_seconds`. A success at least 90 seconds old or in the future is invalid. These checks cannot prove disk writes, webhook permissions or complete delivery.

[Gateway checks](../src/core/health/HealthCheckService.ts) report `bananafederation_discord_up` and `bananafederation_fluxer_up` even without push URLs. Fluxer shard disconnects count until ready or resumed. A configured push URL also requires a successful provider check less than 90 seconds old. Monitor acknowledgement is independent. Pushes reject redirects, time out after five seconds and limit decoded responses to 16 KiB. Checks for the same client do not overlap. A self-hosted outage no longer triggers a public status-page request.

The [Fluxer supervisor](architecture.md#fluxer-recovery) runs with or without a push URL. Checks run every 30 seconds. Without a push URL, five consecutive gateway failures trigger a restart even if a REST probe stalls. Only one REST probe runs at a time. REST failures alone produce at most one warning every ten minutes. With a push URL, REST failures also count toward the five failures. An API block suppresses restart signals while gateway failures continue to count. If the gateway stays down, the first failed check after the block expires can trigger a restart. Successful login clears the failure count. After three attempts without recovery, the next five failures start a 20-minute wait. A failed login or failed client shutdown also starts that wait. Recovery cancels the retry. Shutdown prevents a new login.

A purge can delay later events in the same channel. The relay processes bulk deletions serially. Check the relay logs if a copy remains. A failed destination delete keeps its link and has no separate durable delete retry.

Check `bananafederation_addons_enabled` before interpreting `bananafederation_addons_database_ready` (startup migrations). `bananafederation_addons_degraded` can be 1 while the base is ready. Check for failed migrations, missing or failed modules, isolation failures, a live pause or unavailable samples. Inspect retained failures before resuming work.

[Recovery counts](../src/core/health/recoveryCounts.ts) cover local tables with a three-second PostgreSQL statement timeout. `bananafederation_history_failed`, `bananafederation_archive_blocked` (failed or forbidden channels) and `bananafederation_archive_file_problems` (failed or gone files) contribute to degradation. `bananafederation_history_unfinished` can include sends still in progress. All four counts read -1 when disabled, unavailable or stale. `bananafederation_addons_sample_timestamp_seconds` retains the last successful sample time. Success timestamps start at zero.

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

The current bridge cannot guarantee zero loss. [Catch-up](design/relay-catch-up.md) cannot reconstruct every missed event. [Queue review](../src/modules/relay/MessageQueueService.ts) can retain a marker without content. Retry bodies expire by default after five minutes. Failed record cleanup uses the longer of seven days and the queue TTL. Preserve the source independently. Never treat an empty queue as proof of completeness.

1. Choose recovery point and recovery time objectives. Record an owner and alert threshold for missed backups and overdue restore exercises.
2. Quiesce the bridge, archive workers and offline jobs. Coordinate Fluxer writers and object storage at the same recovery point. Capture consistent PostgreSQL backups including migration history, grant definitions and required recovery logs.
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

**Warning.** This optional [archive operation](../src/modules/archive/review.ts) changes the local archive even in read-only and dry-run modes. Confirmed removals can delete local messages and unshared file bytes. Rehearse on an isolated copy and preserve a coordinated recovery point before enabling it. Use the [offline integrity check](#archive-integrity-check) for inspection alone.

1. Verify the archive volume, the guild link, the Discord snapshot, channel exclusions and the bot's access to message history and message content. Use one archive writer.
2. Select up to 50 exact Discord channel or thread IDs in `BF_ARCHIVE_RECONCILE_CHANNELS`. Separate the IDs with commas or spaces. Empty or unset disables historical reconciliation. There is no wildcard. Selecting a parent does not select its threads.
3. Monitor the archive log for historical checks, confirmed removals and deferred checks. The worker handles one eligible page per pass after the ordinary walk. A busy archive can delay a sweep. Verify that the selected targets actually appear in the snapshot and have reached `current`. A missing, excluded, failed or forbidden target cannot be certified by an idle worker.
4. Compare the result with the independent source inventory and check the restored archive for outstanding file problems. A completed sweep means the worker reached its fixed upper ID. It cannot attest to events Discord never returned.
5. To stop further historical work, clear the list and restart the candidate under the normal change procedure. Existing checkpoints remain. Disabling a sweep cannot undo prior edits or removals.

**Scope.** [Snapshot selection](../src/modules/archive/targets.ts) includes archived threads with a known parent even when the newest ID has not changed. Channel, thread and category exclusions take precedence. The worker reads Discord and updates local archive rows. It does not post, reopen threads, edit Discord or change Fluxer copies. The snapshot reader has [per-parent limits](../src/modules/guild-sync/readers/discord.ts) and permissions can leave gaps. Channel registration and progress reads use 2,000-row batches and reject more than 100,000 targets per guild.

**Decision rules.** Each sweep fixes the upper ID at the ordinary walk's saved position. The worker merges at most 100 IDs in numeric order per page. It requests up to five missing messages individually. Only a [direct Discord HTTP 404 with Unknown Message](../src/modules/archive/source.ts) confirms removal. A short or empty page, generic 404, inaccessible channel or malformed reply cannot authorize deletion. A conflict or apparent loss of all text and attachments without a new revision holds the checkpoint. Opt-outs and existing redactions take precedence. The worker registers missing file references for normal retries. It cannot restore unavailable source bytes or detect all damaged files by comparing messages.

**Timing.** Each review has a 20-second cooperative request budget within the archive pass. SDK queues, database locks and filesystem calls can extend elapsed time. Transient failures defer the next attempt by 1, 2, 4 or 8 minutes. Other failures, the fifth consecutive failure and completed sweeps defer another check for 24 hours. The next actual pass can run later. The regular walk, gateway updates and file retries have independent schedules. Attachment retries request a fresh URL after HTTP 403 or 404 and retain the five-failure ceiling.

**Schema and rollback.** Add-on migration [00019](../src/core/db/moduleMigrations/00019-archive-review.ts) adds four progress fields to the archive channel table. The add-on migrator runs even when the review list is empty if add-ons are enabled. Allow for the PostgreSQL table lock. The review checkpoint commits with the local message and file references. File removal follows commit. Rolling the migration back discards sweep progress. It preserves the ordinary cursor and the archive as it stands at rollback. Use the coordinated restore procedure for recovery of earlier data. Reapply current deletion and opt-out decisions before displaying any restored content.

## Archive integrity check

**Warning.** Use an isolated, immutable restore of the BananaFederation PostgreSQL database and its matching archive volume. Stop all writers before taking the pair. Concurrent changes can invalidate counts. Keep the original backup intact. The command reads private data and may scan every message and file.

1. Mount the restored archive read-only. Set `BF_ARCHIVE_DIR` to the absolute directory containing `files/`. Use real directories throughout the path.
2. Supply `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` for a read-only role on the restored BananaFederation database. Set `BF_DB_PORT` if it differs from 5432. Use a clean environment without bot tokens.
3. Run `node dist/tools/archiveVerify.js` from the matching build. Save the JSON report and exit status. The [inspector](../src/tools/archiveVerify.ts) does not start the bot, migrate tables, delete files or repair data.
4. Compare the message, stored reference and distinct blob counts with the backup inventory. An empty database and empty volume can agree. Check the independent backup manifest and recovery point.
5. Investigate all findings before release. Keep any restored personal data fenced until opt-outs and deletion decisions are current.

| Exit | Meaning |
| --- | --- |
| 0 | All checks passed within the requested scope. |
| 1 | Inspection incomplete. Check settings, schema, access, timeouts and snapshot stability. |
| 2 | Inspection completed with findings. Pending, failed or unavailable files also produce this result. |

The [catalog check](../src/modules/archive/auditStore.ts) counts incomplete files, invalid metadata, opt-out conflicts, missing references, stale attachments and conflicting attachment sizes. The [file check](../src/modules/archive/verify.ts) compares stored sizes and SHA-256 digests with regular files under `files/ab/<digest>`. Multiple references can share one blob. Shared stickers can survive deletion of their original message. Unexpected entries, unsafe sizes and unreferenced files require review. Never delete a file solely because of a report.

Use `node dist/tools/archiveVerify.js --prefix ab` for one lowercase hexadecimal shard. Only the blob totals and disk scan narrow to that shard. Message and file row checks still cover the database. A single shard cannot establish a full restore. Each query has a 30-second statement timeout and 5-second lock timeout. The scan checks a 24-hour deadline between operations and allows 10 minutes per file, 1 GiB per blob and one million entries per directory. Blocked filesystem calls can exceed these deadlines.

**Writer requirements.** Allow one trusted writer on a private volume. Protect its parent directories from concurrent modification. The writer rejects redirected directories and serializes operations per digest within one process. Page reads and observed edits or deletions queue per channel. A page or observed edit updates message and file rows in one transaction. Downloads can finish later. Cleanup runs after commit. A crash can leave orphaned bytes. A malformed page holds the cursor. Check failed channels and retry queues separately. This inspection cannot identify Discord messages or events absent from both copies, audit backup retention, or validate member snapshots, temporary files or Fluxer objects.

## Verification

**Warning.** Use an empty, disposable PostgreSQL cluster. The integration suite drops named databases and creates roles. It can report skipped tests if the URL is missing.

The [history rehearsal](../test/integration/history-rehearsal.ts) runs with 100 synthetic records in the integration suite. For a larger rehearsal, set `BF_TEST_POSTGRES_URL` to the disposable cluster. Run the following command without another integration suite using that cluster.

~~~sh
BF_TEST_HISTORY_SCALE=1 timeout 120 node --import tsx --test --test-name-pattern='upgrades populated' test/integration/history-resolution.test.ts
~~~

The larger test seeds 500,000 deliveries at migration 00019 and checks the upgrade, a second startup, delivery IDs, hashes, and reservation settlement. `exclusiveUpperMs` spans the first table alteration through commit acknowledgement. It includes client overhead and any lock wait. `migrationMs` also includes validation and migration bookkeeping. Measure storage latency, concurrent writes and actual gateway behavior separately.

See [architecture and test coverage](architecture.md#testing). Run the [local checks](../README.md#verification). Run `corepack pnpm run test:integration` with `BF_TEST_POSTGRES_URL` set only for this command. Require zero skipped tests. Run `corepack pnpm audit` and `git diff --check`. Build the image from a clean source context. Run the [image check](../README.md#build-an-isolated-candidate) to initialize disposable PostgreSQL twice on isolated networks. A local synthetic restore checks the procedure. It cannot establish off-host availability, real platform behavior or the recovery time of a live installation.

## Chat commands

Either server can request a bridge with `!b link <remote-guild-id>`. Verify the requesting server with its administrator before accepting. Run `!b link accept <code>` in the target server within 10 minutes. Each side requires Manage Guild.
A new request replaces that server’s previous code. At most three live requests can target one server. A fourth replaces the oldest request for that target. If 64 requests still remain across both platforms, the next request replaces the oldest overall.
If chat requests keep expiring or getting replaced, [create the bridge in the dashboard](#dashboard-link-operations) with Manage Guild on both servers.

Codes ignore case and surrounding whitespace. Malformed codes show usage without counting toward the five failed attempts.
Restarting clears pending codes and failure counts. Existing bridges need no migration.
After five failed code checks in one receiving server, wait until 10 minutes have passed since its first failure. Unknown, expired, replaced, used and misdirected codes give the same error.
Use `!b link confirm` only for channel links.

`!b list` sends up to 10 messages, each with at most 10 embeds and 6,000 characters of embed text. If more results remain, message 10 says “List truncated at 10 messages. Some links are omitted.”
Owner reports for `list all` and server IDs go by DM, including bridges with no channel pairs. Open DMs before requesting a report.
If `!b stats` cannot load statistics, check the log for `Statistics query failed:` and the database error.

## Dashboard link operations

Creating a bridge requires Manage Guild on both servers. Removing it requires Manage Guild on either server. Channel listing, preview, linking and unlinking require Manage Webhooks on either server. Missing and inaccessible links return the same 403. Unknown API routes return 404. Invite links accept an optional guild ID of 15 to 25 digits.

The dashboard and chat share [channel linking](../src/modules/links/linkChannel.ts) and [unlinking](../src/modules/links/unlinkWebhooks.ts). A failed pair triggers cleanup of its new webhooks. Automatic linking continues with the next pair. Unlink rejects a replaced row. Guild unlink lists channels inside the transaction and stops on failure. Webhook cleanup follows successful database removal. If cleanup fails, check the logged webhook ID on the affected platform before deleting a leftover webhook.

## Message ownership

**Warning.** Running installer v2 or v3 with `-v message_ownership=on` grants the bridge login the ability to assign any eligible bot webhook copy to any human member of the registered guild.
The bridge host holds webhook tokens and can post arbitrary text. With this capability, an attacker who compromises the host can make that text appear under a real member's name and avatar in that server.
Fluxer's rows do not record the Discord author. The database cannot verify authorship. This is why ownership is off by default.
Protect the login even when the switch is off. Use a dedicated bot and webhook credentials.
Inform existing linked members before enabling this. They receive no new confirmation.

### What members should know

- Once transferred, your bridged messages show your Fluxer name and avatar. You can edit or delete them on Fluxer.
- Edits you make on Fluxer stay there. A later edit to the Discord original replaces your Fluxer edit. [Fluxer update handling](../src/wiring/fluxerEvents.ts) skips messages with a webhook ID. Transferred copies keep that ID.
- Where we mirror deletes, deleting the Fluxer copy can also delete the Discord original.
- Fluxer’s “delete my messages” includes these copies.
- Changing your Discord display name no longer changes these copies. They use your Fluxer profile.
- In transferred forum and media posts you started, you’re the original poster. You can rename, archive, lock and tag the post on Fluxer. Unlocking it or changing moderated tags requires moderator permissions.
- Changes you make to the post on Fluxer are copied to the Discord post, including locking it.
- The profile popout and author menu on these messages still show the webhook version.

### Enable ownership

**Discord moderation warning.** [Two-way thread settings](../src/modules/threads/threadSettings.ts) let a linked owner rename, archive, lock or tag a post on Fluxer and have the bot apply the change on Discord. This lets a member lock the Discord post through the bot even when they lack Discord’s moderator permission to lock it directly.

**Before applying**, check the bot’s roles in Fluxer server settings and the permission overrides on each parent forum or media channel. Verify effective **Manage Threads** there or **Administrator** on the server. The bot needs this access to keep syncing thread settings after the member gains owner rights.

After message transfers the bridge checks bot-owned posts whose starter already belongs to the linked member. It also checks older transfers. Unlinked starters stay with the bot. Fluxer shows OP only on the owner’s messages in forum and media posts. Text-channel threads have no OP label. A database transfer sends no gateway event. If OP is stale, wait for a real thread settings update or schedule a cold restart of the Fluxer gateway to reload active threads. Then reload open clients. A client reload alone can reuse stale gateway data.

Fluxer release `2026.1130.3209` dispatches `THREAD_UPDATE` only when `changes.length > 0` (`ThreadModifyService.ts`, `updateThread`). `ThreadMappers.ts` excludes the owner from `serializeThreadForAudit`, so an unchanged patch cannot refresh it. `ThreadDispatch.ts` uses `threadUpdateEvent` with `mapThreadToResponse`, which includes `owner_id`. The gateway loads active threads through `threads/load.gleam` (`fetch`) and `threads/store.gleam` (`install_payload`, `thread_update`). The API reads their channels through `ThreadRpcData.ts` (`loadThreadCollectionRpcData`) and `ThreadViews.ts` (`loadThreadViews`).

If only message transfers are installed, they continue. Re-run the current installer with `-v message_ownership=on` to enable post transfers. Preserve `-v webhook_rotation=on` if enabled.

1. [Extract the installer from the image that will run](#enhanced-fluxer-access). As Fluxer owner, repeat the psql command for each guild with `-v message_ownership=on` before `-f`. Only lowercase `on` is valid. Keep the original role, guild and bot arguments. Version 2 or 3 describes the layout in both modes.
2. Set `BF_ADDONS_MODE=dry-run` and `BF_ADDONS_ALLOW_APPLY=false`. An existing per-link apply approval can otherwise allow writes.
3. Enable `BF_ADDONS_ENABLED`, `BF_ADDON_IDENTITY`, `BF_ADDON_NAME_SYNC` and `BF_ADDON_MESSAGE_OWNERSHIP`. Configure the dedicated Fluxer login. Restart the bridge.
4. Check the Discord-led link's kill switch and mode. Read the per-batch `[ownership] preview eligible=` counts. Check completed previews with `SELECT status, count(*), sum(eligible) FROM addon_ownership_jobs GROUP BY status` on the bridge. Repeated previews revisit copies. Do not sum repeated logs.
5. **Back up Fluxer's database before the first apply.** Verify restoration. Preserve the bridge database and ledger too.
6. Review all enabled add-ons and previously approved links. Enable `BF_ADDONS_ALLOW_APPLY=true` only after approval. Use the existing per-guild apply control. Check given, already and refused counts. Message refusals are final. The database omits refused threads without a reason. The bridge retries mapped refusals twice, at least ten minutes apart. If the bot ownership step fails, message transfers continue and post retries wait.
7. To stop transfers, use the guild kill switch or disable `BF_ADDON_MESSAGE_OWNERSHIP` and restart. Allow any in-flight batch to finish.

Linked members see their current Fluxer name and avatar after reloading. New copies wait at least ten minutes.
The webhook can still edit and delete them. Search still lists them as webhook-authored until Fluxer reindexes.
The profile popout and author menu still use the webhook form. History opt-outs skip future transfers.
Unlinking stops new transfers. It leaves earlier messages and posts with the first account, even after relinking to a different account.

A batch already in flight can finish after unlink. The bridge records completed transfers in the ledger.
A member outside the Fluxer guild waits 24 hours for another check. A lock timeout or mode change skips the batch without a failure penalty.
The Fluxer pool allows 10 seconds to connect, 15 seconds per server statement and 17 seconds for the client to receive a response.
The ownership function limits each lock wait to three seconds. Preview takes no row locks.

### Upgrade or roll back post ownership

**Deploy the new bridge image first.** The previous image rejects the extended channel layout and pauses message transfers if you install the new SQL first.

Use verified local image references for `NEW_IMAGE` and `PREVIOUS_IMAGE`. Set `GUILD_ID` and `BOT_ID` to the registered Fluxer IDs. Run psql as the Fluxer owner. Repeat the installer command per guild. Preserve any custom `-v bridge_role=...` and add `-v webhook_rotation=on` if rotation must remain enabled. Stop on any error.

~~~sh
BF_IMAGE="${NEW_IMAGE:?}" docker compose up -d bananafederation
docker compose logs bananafederation
~~~

Confirm the new image started and module migration `00022-thread-ownership` applied. Then install its SQL.

~~~sh
sql_dir=$(mktemp -d)
docker run --rm --network none --entrypoint cat "${NEW_IMAGE:?}" /app/deploy/fluxer-bridge.sql > "$sql_dir/new.sql"
psql -X -v ON_ERROR_STOP=1 -v guild_id="${GUILD_ID:?}" -v bot_id="${BOT_ID:?}" -v message_ownership=on -f "$sql_dir/new.sql"
~~~

**For rollback, resolve pending webhook rotations first.** Stop the bridge. If rotations are pending, [run recovery](#rotate-a-fluxer-webhook-token) with `--all --recover` using the current image. Confirm the `--all` preview shows zero pending rotations.

If you never enabled message ownership, you can run the previous image without changing the installer.

Otherwise, restore the previous installer before starting the previous image. Drop both functions that installer 2 cannot remove. This removes their grants for all registered guilds. Transferred posts keep their owners.

~~~sh
sql_dir=$(mktemp -d)
docker run --rm --network none --entrypoint cat "${PREVIOUS_IMAGE:?}" /app/deploy/fluxer-bridge.sql > "$sql_dir/previous.sql"
docker compose stop bananafederation
psql -X -v ON_ERROR_STOP=1 -c 'DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text,text,text[],boolean);'
psql -X -v ON_ERROR_STOP=1 -c 'DROP FUNCTION IF EXISTS bananafederation.rotate_webhook_token(text,text,text,text,boolean);'
psql -X -v ON_ERROR_STOP=1 -v guild_id="${GUILD_ID:?}" -v bot_id="${BOT_ID:?}" -v message_ownership=on -f "$sql_dir/previous.sql"
BF_IMAGE="${PREVIOUS_IMAGE:?}" docker compose up -d bananafederation
~~~

Keep `BF_IMAGE` in your deployment configuration aligned with the running image.

### Disable ownership or roll back the installer

**Warning.** Disabling the switch leaves the database grant in place. Dropping the functions affects every registered guild.
Neither action reverses transfers. Back up the current functions, grants and guild registrations before changing the installer.

1. Set `BF_ADDON_MESSAGE_OWNERSHIP=false`. Restart the bridge. Allow any in-flight batch to finish.
2. [Extract the installer from the image that will run](#enhanced-fluxer-access). As Fluxer owner, repeat the psql command with the original role, guild and bot arguments. Omit `message_ownership` to remove both functions. Do not pass `off`.

For immediate withdrawal without reinstalling, run this as the Fluxer owner on the Fluxer database.

~~~sql
DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text, text, text[], boolean);
DROP FUNCTION bananafederation.give_messages_to_member(text, text, text[], text[], boolean);
~~~

If ownership is enabled while the function is absent, the bridge warns once per unchanged problem and skips transfers. Name, thread and search maintenance continue on a compatible layout.

**Warning.** The BananaFederation v1 installer cannot replace the v2 return type of `storage_contract()`. Stop the bridge before removing that function.
To return to v1, withdraw ownership as above. As the Fluxer owner, run `DROP FUNCTION bananafederation.storage_contract();` without `CASCADE`.
Run the BananaFederation v1 installer with the original role, guild and bot parameters for each registration.
Verify that `SELECT installer_version FROM bananafederation.storage_contract()` returns 1. Restart with ownership disabled.

### Manual reversal

**Warning.** Stop the bridge and Fluxer. Back up both databases. Rehearse on a restore.
This procedure reverses message ownership only. It leaves post owners and their rights in place. Review `"threadOutcome"` against the backup separately. It cannot restore edits, deleted messages or a mirrored deletion.
Use a private working directory. Export the reviewed guild link's ledger with psql on the bridge.
Replace the example UUID. Review `already` separately against pre-apply backups because a lost reply can produce that outcome.
Check `refused` rows against the pre-apply backup alongside `given` and `already` because a stop between transfer and ledger write followed by a relink can leave a message owned by the first account but recorded as refused for the new account.
Include those IDs only after proving that this rollout assigned them.

~~~sql
\copy (SELECT "fluxerMessageId","fluxerUserId" FROM addon_ownership_copies WHERE outcome='given' AND "guildLinkId"='00000000-0000-0000-0000-000000000000') TO 'ownership.csv' CSV
~~~

Run this as the Fluxer owner in psql. Review all three counts before committing.
Use `ROLLBACK` on any discrepancy. Investigate missing, deleted or changed rows separately.

~~~sql
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE undo_ids (mid text PRIMARY KEY, uid text NOT NULL) ON COMMIT DROP;
\copy undo_ids FROM 'ownership.csv' CSV
CREATE TEMP TABLE undo_matches ON COMMIT DROP AS
SELECT m.row_key AS message_key, i.row_key AS index_key
FROM undo_ids u
JOIN public.fluxer_kv i ON i.table_name='messages_by_author_id_v2'
 AND i.row_data->'message_id'->>'value'=u.mid
 AND i.row_data->'author_id'->>'value'=u.uid
JOIN public.fluxer_kv m ON m.table_name='messages' AND m.sort_id=u.mid::bigint
 AND m.row_data->'message_id'=i.row_data->'message_id'
 AND m.row_data->'channel_id'=i.row_data->'channel_id'
 AND m.row_data->'author_id'=i.row_data->'author_id'
 AND jsonb_typeof(m.row_data->'webhook_id')='object';
SELECT (SELECT count(*) FROM undo_ids) AS requested,
       count(DISTINCT message_key) AS messages, count(DISTINCT index_key) AS indices
FROM undo_matches;
UPDATE public.fluxer_kv m SET row_data=m.row_data-'author_id', updated_at=now()
FROM undo_matches u WHERE m.table_name='messages' AND m.row_key=u.message_key;
DELETE FROM public.fluxer_kv i USING undo_matches u
WHERE i.table_name='messages_by_author_id_v2' AND i.row_key=u.index_key;
-- Check both affected row counts. Issue COMMIT only after review.
~~~

Keep the ledger so the bridge skips the reversed IDs. Remove the private export after verification.
Restart with ownership disabled. Verify webhook edits, attribution and the author index before reopening traffic.

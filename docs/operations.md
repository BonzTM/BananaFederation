# Operating BananaFederation

This guide is for the person who runs the bridge. Run one process per installation. This software is pre-release. Test each image on an isolated copy before production.

<a id="write-boundaries"></a>
## What each feature can change

A **dry-run** previews server changes. **Apply** lets the bridge make them when both the server and `BF_ADDONS_ALLOW_APPLY` allow it. **Read-only** takes priority over both. The [Discord command](commands.md#server-sync) `!b sync kill on` forces read-only for that server.

| Feature | What can change | How to stop it |
|---|---|---|
| Base relay | The bridge posts messages through webhooks, which let it speak in a channel. It mirrors edits and deletes, records linked messages, retries failures and catches up after downtime. | Unlink the channel or stop the bridge. Add-on settings do not stop chat, commands, health checks or the dashboard. |
| Server sync | Apply can change Fluxer roles, permissions, channels, emoji and stickers. Review existing objects, exclusions, access overrides and deletions before approval. | Pause with `!b sync kill on`. |
| Threads, pins and reactions | Even during previews, the bot copies thread messages and pins and reacts once per emoji. [Thread settings](design/two-way-thread-settings.md) can travel both ways in apply mode. | Run `!b sync mode read-only`. |
| History | Apply publishes older Discord messages and later changes on Fluxer. Check opt-outs, exclusions, mentions and whether a failed import left a thread open. | Switch to dry-run. |
| Account linking | Private messages can link accounts. Apply can change nicknames, roles, bans and timeouts. Check role mappings and overrides against current permissions. | Pause server changes. Before disabling account linking, check pending role removals on every server linked at the time of unlinking. |
| Archive | Every mode saves Discord content locally. Personal details can remain after text removal. | Disable the archive. Protect the files and database together. |
| Name sync | Apply updates names, gives threads to the bot and lets search include earlier messages. The bridge can refresh recent messages by updating only their flags. | Pause server changes. This feature alone cannot make a member the author. |
| Ownership | Apply can assign Discord messages and posts to real Fluxer members. | Pause server changes and [withdraw database access](#disable-ownership-or-roll-back-the-installer) if needed. |
| Offline tools | Separately authorized tools can change both databases during maintenance. | Stop the tool itself. Server switches have no effect. Rehearse in isolation first. |

**Warning.** No mode isolates a restored or test installation. Before starting one, block access to production chat services, webhooks and databases. Never mount production credentials in a test.

## Upgrade to a new image

Moving from the earlier product? Follow the migration link in [Get started](../README.md#get-started). Only use the [extended checks](#candidate-upgrade) when the release notes flag a risky upgrade.

**Warning.** Startup can change the database and send missed messages. Keep the old image reference. If you use ownership, follow the [installer order](#upgrade-or-roll-back-post-ownership).

1. Pin the [verified image](installation.md#container-images) with `export BF_IMAGE='<tagged-image>@sha256:<digest>'` in your deployment shell.
2. [Back up the stopped installation](#coordinated-backup-and-restore). Leave the bridge stopped.
3. Run `docker pull "$BF_IMAGE"`.
4. Run `docker compose up -d bananafederation`.
5. Check `docker compose logs bananafederation` for `Database migrations up to date.` and, if add-ons changed, `[addons] Applied migrations:`.
6. Check [readiness and add-on health](#diagnostics). Review [history notices](#history-import-results) separately.

Keep the same image reference in your deployment configuration for future starts.

<a id="candidate-upgrade"></a>
### Before a risky upgrade

**Warning.** Use disposable accounts and private test servers. Keep secrets out of reports. Stop on unexpected access, missing delivery records, repeated reconnects, duplicate messages, migration failures or missing files. Resolve discrepancies before resuming.

| Check | What to verify |
|---|---|
| Recovery | Record the revision, digest, configuration locations, database and schema versions, volume names, ownership and sizes. Keep the old image, files, SQL, grants, webhook IDs and outstanding work. Schedule downtime if you cannot capture a consistent backup. Verify a restore before deployment. |
| Image and storage | Use the pinned image or [build from reviewed source](../CONTRIBUTING.md#verification). Test UID/GID 1000 on isolated `/config` and archive volumes. Preserve existing ownership until a change is approved. |
| Database | Check disk space, connections and PostgreSQL access. Time migrations on restored data. Stop on timeout. Connections and locks have 10 seconds each. Statements have 60 seconds. |
| Delivery | Run [queue preflight](#queue-inspection) before migration. Resolve duplicates and check earlier sends, [unfinished imports](#unconfirmed-history-delivery), the catch-up window and [first thread scan](design/relay-catch-up.md#thread-and-forum-recovery). |
| Permissions | Keep name sync disabled until [access tests](#enhanced-fluxer-access) show both allowed and denied operations work. Check dashboard login and private monitoring. |
| Restart | Confirm a second startup runs no migrations. Test both bots with messages, replies, files, edits, deletes, reconnects and a permission denial. |
| Cutover | Stop the old process. Prevent replicas and scheduled tools from starting. Restore approved features one at a time. |

| Migration | Effect |
|---|---|
| Base 00003 | The bridge records pending sends, receipts, retry times and checkpoints. Each source must be unique within its direction. |
| Base 00005 | The bridge stores replacement webhook tokens until it confirms the change. |
| Add-ons 00017 and 00018 | The bridge tracks role removals after unlinking and resumes missed thread messages. |
| Add-ons 00019 and 00020 | The bridge tracks archive reviews and attempts to deliver older messages. |
| Add-ons 00021 and 00022 | The database gains fields to track message and post ownership even if transfers are off. |
| Add-on 00023 | The bridge records skipped messages and which import results it has announced. |

### Message link index

**Warning.** Before the first startup with base migration 00004, finish backups and long transactions. Backups and long transactions can block the build and cleanup. Rehearse on restored data first.

The migration controls its own transaction. It indexes `message_links."channelLinkId"` to speed up channel removal. Both [concurrent scans](https://www.postgresql.org/docs/16/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY) allow writes. Start one bridge and look for `Database migrations up to date.`

A failure stops startup. The bridge tries to remove the invalid index immediately and retries cleanup on restart. Wait for blocking transactions after a lock timeout. After a statement timeout check table size and build duration. The same limits apply on every attempt. A valid matching index stays. A conflicting definition needs investigation.

### Roll back

**Warning.** No command undoes database migrations. Restoring the backup replaces live data. Save and reconcile any later activity first. Stop both versions until you reconcile delivery records, deletions and privacy choices. Never let an older bridge retry unresolved sends.

1. Run `docker compose stop bananafederation`.
2. Resolve [pending rotations](#rotate-a-fluxer-webhook-token) with the current image.
3. With the bridge stopped, use the commands in [Restore a backup](#restore-a-backup) to restore the pre-upgrade dump into the **production database**. Restore the matching files and grants.
4. Select the saved image with `export BF_IMAGE='<previous-image-with-digest>'`.
5. After independent verification, start one instance with `docker compose up -d bananafederation`.

<a id="coordinated-backup-and-restore"></a>
## Back up and restore

### Simple backup

**Warning.** Use an empty private directory on encrypted storage. Redirecting output overwrites files. Stop on errors. Backups contain private messages and credentials. If you use the archive or Fluxer database, [coordinate all stores](#coordinated-backup-for-archive-and-fluxer-features) first.

1. Stop the bridge with `docker compose stop bananafederation`.
2. Dump the bridge database with a backup login. For external PostgreSQL run this on a trusted host.

~~~sh
pg_dump -h <host> -U <backup-login> -d <bridge-database> -Fc -f bridge.dump
~~~

For bundled PostgreSQL use this instead.

~~~sh
docker compose exec -T postgres pg_dump -U postgres -d bananafederation -Fc > bridge.dump
~~~

3. Copy the stopped service's configuration volume with `docker compose cp -a bananafederation:/config ./config-backup`.
4. If mounted at `/archive`, copy the archive with `docker compose cp -a bananafederation:/archive ./archive-backup`.
5. Verify the dump and files on an isolated restore.
6. For a backup alone, resume with `docker compose start bananafederation`. During maintenance leave it stopped.

### Restore a backup

**Warning.** These commands drop and recreate the database named in the dump. A production restore replaces live data. You lose everything written since the backup. Confirm the host, database and backup date. Check that the roles match and no other clients are connected. Keep the original backup intact. For rehearsals and inspections, use an isolated PostgreSQL server and block external traffic before starting restored software.

1. Restore the original database roles and grants from your protected backups.
2. Restore the dump as an administrator connected to a different database. Choose one command.

~~~sh
# External PostgreSQL
pg_restore -h <restore-host> -U <admin> -d postgres --clean --if-exists --create --exit-on-error bridge.dump
# Bundled PostgreSQL in the isolated Compose project
docker compose exec -T postgres pg_restore -U postgres -d postgres --clean --if-exists --create --exit-on-error < bridge.dump
~~~

3. Create the stopped bridge on fresh storage with `docker compose up --no-start --no-deps bananafederation`.
4. Restore configuration with `docker compose cp -a ./config-backup/. bananafederation:/config`.
5. If archived, restore files with `docker compose cp -a ./archive-backup/. bananafederation:/archive`.
6. Verify UID 1000 access and the [archive contents](#archive-integrity-check) before allowing traffic.

### Coordinated backup for archive and Fluxer features

**Warning.** A clean archive or empty queue cannot prove that nothing was lost. [Catch-up](design/relay-catch-up.md) misses some events and [retry records](design/relay-catch-up.md#channel-delivery) can lose their text. For zero loss, pause activity at its source or independently record every event and file through the final write, including edits, deletions, opt-outs and pending deliveries. Record the final sequence for each source and partition. Stop if any evidence is missing.

| Stage | What to preserve or compare |
|---|---|
| Plan | Assign an owner. Set limits for lost time and recovery duration. Alert on missed backups and overdue restore tests. |
| Capture | Stop the bridge, archive jobs and maintenance tools. Pause Fluxer changes. Use the backup commands above together with matching Fluxer database and object backups. Include migration records, roles, grants, recovery logs and configuration. Keep encryption and signing keys in secret storage. |
| Protect | Record file counts, sizes, SHA-256 hashes, versions, approved scope and restore order. Encrypt and replicate off-host with separate access controls. Verify the remote digest, backup time and age. A local snapshot can fail with the original. |
| Restore | Restore databases before matching objects and archive volumes. Use matching applications with disposable credentials. Compare row counts, keys, links, migrations, delivery IDs and unfinished jobs. Check every file hash and look for missing or unreferenced files. |
| Reopen | Reapply later deletions and opt-outs before exposing content. Verify conversations, timestamps, replies, pins, post owners and search through the isolated API. Record elapsed time, possible losses, differences and acceptance criteria. |

<a id="diagnostics"></a>
## Monitor

Restrict logs to operators.

<a id="readiness-and-degraded-operation"></a>
### Health endpoints

**Warning.** The health and metrics port has no authentication. Do not publish it to the internet. Let only your monitoring system reach it.

The bridge serves three paths on `BF_METRICS_PORT` (default 9091). They accept GET and HEAD. Other methods get 405. Unknown paths get 404. The endpoints report the bridge's last recorded state. They do not query the database or the chat platforms.

| Path | Answer | Use |
| --- | --- | --- |
| `/livez` | The process returns 204 while it can answer HTTP requests. | Check whether the process is alive. Do not restart the bridge only because Discord or Fluxer is down. |
| `/readyz` | The bridge returns 204 when ready and 503 otherwise. | Use this check for alerts. Expect 503 during startup, during add-on shutdown, while a gateway is disconnected, while Fluxer's API blocks the bot, and when the database check failed or is out of date. |
| `/metrics` | The bridge reports Prometheus metrics. | Configure collection as described in [Metrics](#metrics). |

Compose does not publish this port. Replace 9091 if you changed the port. To check readiness from the Docker host, run:

    docker compose exec bananafederation node -e "fetch('http://127.0.0.1:9091/readyz').then(r=>{console.log(r.status);process.exit(r.status===204?0:1)})"

The bridge refreshes this state every 30 seconds. Samples never overlap. The database check confirms that PostgreSQL accepts writes and that the bridge may insert into and delete from its message link table. It changes no rows. A result at least 90 seconds old or dated in the future counts as a failure. These checks cannot prove that webhooks work or that every message arrived.

### Fluxer reconnects

- Every 30 seconds the bridge checks its Fluxer gateway connection.
- If `BF_FLUXER_HEALTH_URL` is set, failed Fluxer API checks also count as failures. Without the URL, failed API checks only log a warning, at most once every ten minutes.
- After five failed checks in a row, the bridge reconnects to Fluxer.
- After three reconnects that do not help, the next five failures start a 20-minute wait. A failed login or a failed disconnect also starts this wait.
- While Fluxer's API blocks the bot, the bridge does not reconnect. Failures still count, so the first failed check after the block ends can start a reconnect.

Only one API probe runs at a time. Without a health URL, the bridge can reconnect even if the API check hangs. Successful login clears failures. Recovery cancels pending retries. Shutdown prevents another login.

### Metrics

The endpoint also exports default process metrics. Check enable flags before interpreting feature samples.

| Metric | Meaning |
|---|---|
| `bananafederation_relay_ready` | 1 when base relay dependencies are ready |
| `bananafederation_database_ready` | 1 when the base database probe is fresh and available |
| `bananafederation_database_success_timestamp_seconds` | Last successful base database sample |
| `bananafederation_addons_enabled` | 1 when add-ons are configured |
| `bananafederation_addons_database_ready` | 1 if add-on startup migrations succeeded |
| `bananafederation_addons_degraded` | 1 on add-on startup, isolation, sampling, history or archive problems |
| `bananafederation_addons_sample_timestamp_seconds` | Last successful add-on recovery sample |
| `bananafederation_history_unfinished` | Unfinished history reservations including in-flight sends, -1 unknown |
| `bananafederation_history_failed` | Failed history jobs, -1 unknown |
| `bananafederation_archive_blocked` | Failed or forbidden archive channels, -1 unknown |
| `bananafederation_archive_file_problems` | Failed or unavailable archive files, -1 unknown |
| `bananafederation_queue_enabled` | 1 if the retry queue is enabled |
| `bananafederation_queue_sample_timestamp_seconds` | Last successful queue sample |
| `bananafederation_channel_recovery_enabled` | 1 if channel catch-up is enabled |
| `bananafederation_channel_recovery_sample_timestamp_seconds` | Last channel catch-up result |
| `bananafederation_queue_oldest_seconds` | Age of oldest unresolved queue entry, -1 before sampling |
| `bananafederation_queue_review` | Rejected, expired or exhausted queue entries, -1 before sampling |
| `bananafederation_channel_recovery_failures` | Failed reads and deliveries in the last channel scan |
| `bananafederation_channel_recovery_pending` | Incomplete channel directions in the last scan, -1 when unavailable |
| `bananafederation_channel_recovery_success_timestamp_seconds` | Time of last complete channel scan |
| `bananafederation_discord_up` | 1 if Discord bot is healthy, 0 otherwise |
| `bananafederation_fluxer_up` | 1 if Fluxer bot is healthy, 0 otherwise |
| `bananafederation_health_ping_ms` | Health check round-trip ping in milliseconds by bot |
| `bananafederation_messages_relayed_total` | Total number of messages successfully relayed by direction |
| `bananafederation_message_relay_errors_total` | Total number of message relay errors by direction |
| `bananafederation_typing_sent_total` | Successful typing sends by direction. |
| `bananafederation_typing_throttled_total` | Throttled events by direction. |

| Reading | How to interpret it |
|---|---|
| Typing | Counters appear after the first event. A recent lookup that found no link can delay typing for 30 seconds. Delivery of typing events to bots on a live Fluxer server remains unverified. |
| Platform health | Both connection gauges work without [health URLs](configuration.md#monitoring-and-fluxer). A disconnected Fluxer connection counts as down until it resumes. With a health URL, a successful platform check must also be less than 90 seconds old. |
| Monitoring | The bridge tracks the monitor’s response separately from platform health. It refuses redirects and limits each update to five seconds and 16 KiB of decoded response data. It runs only one check at a time for each client. |
| Add-ons | Check which add-ons are enabled before checking migrations. Add-ons can fail even when the relay is ready. Before resuming, check for failures, missing or paused features and outdated readings. |
| Recovery | The four history and archive counts show −1 if the feature is off or the data is unavailable or outdated. Each query has three seconds to finish. The bridge may still be sending unfinished messages. Investigate failed jobs, blocked channels and file problems. |
| Times | Each time of last success starts at zero. Add-ons keep their last successful reading. First check whether the queue and recovery are enabled. Compare the age of queue readings with the retry interval. The bridge records every scan result but updates the success time only after a complete scan. |

### Example monitoring rules

The [six example warnings](examples/bananafederation.rules.yml) cover missing or unavailable relay targets, add-on degradation, outstanding delivery, stale queue samples, delayed work and incomplete recovery. They assume `job="bananafederation"` and `owner="bridge-operator"`. Adjust routing and thresholds to the actual scrape, drain and recovery intervals. The queue age warning allows two minutes of age plus one minute pending. Allow for evaluation and notification delay before the default five-minute payload expiry. An alert cannot guarantee recovery.

Run the [rule tests](examples/bananafederation.test.yml) from the repository root with the test image cached locally. These commands do not install rules.

~~~sh
timeout 30 docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules --entrypoint /bin/promtool prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996 check rules bananafederation.rules.yml
timeout 30 docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules --entrypoint /bin/promtool prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996 test rules bananafederation.test.yml
~~~

## Troubleshoot

| Symptom | Check | Action |
|---|---|---|
| `bananafederation_addons_degraded` is 1 | `bananafederation_history_failed`, `bananafederation_archive_blocked`, `bananafederation_archive_file_problems` | For failed imports read the logs and [duplicate risks](#unconfirmed-history-delivery) before running `!b sync history retry` on Discord. |
| Copies remain after a purge | Relay logs and destination permissions | Wait while the bot deletes messages one at a time. If deletion fails, the link stays but the bot does not schedule another attempt. |

| Signal | First response |
| --- | --- |
| `bananafederation_channel_recovery_failures` positive | Check readiness, permissions, API block state, malformed results and database writes. Treat a failed read as unknown coverage. |
| `bananafederation_channel_recovery_pending` positive or stuck | Compare multiple passes. Inspect full pages and link limits. Check whether waiting messages will become too old to recover. A value of -1 means unavailable. |
| `bananafederation_channel_recovery_success_timestamp_seconds` stale or zero | Check the worker, gateway bindings and configuration. Zero means no complete scan in this process. A complete scan can include queued work. |
| `bananafederation_queue_oldest_seconds` increasing or `bananafederation_queue_review` positive | Check the saved destination IDs before attempting repairs. If the destination ID is recorded, repair the link before considering another send. Expired payloads require re-verification of the source and destination. Both gauges start at -1. |
| Archive backlog or low storage | Verify file volume, free-space reserve, failed downloads, blob hashes and reference counts. Preserve redactions on replay. |
| Structural drift or blocked access | Inspect the saved plan, snapshot age, effective roles, exclusions and authority. Pause apply on uncertain ownership. |

There is no generic safe replay button for ambiguous sends. Preserve the queue identifiers and compare against the platform and recorded mapping. Escalate unresolved discrepancies for an approved repair. Do not manually edit mapping tables.

### Queue inspection

**Warning.** Queue identifiers can identify private messages. Keep output private. Inspect a snapshot isolated from all writers for a consistent list. An in-flight send and an interrupted send can look identical. Do not requeue or delete an unknown entry. Do not disable the queue or downgrade while unresolved work remains.

The inspection tool opens only the BananaFederation database. It runs no migrations or clients. It reads the exported environment directly. It needs no bot tokens. Use a read-only PostgreSQL account.

1. Export `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` or `BF_DB_PASS`. The default port is 5432.
2. Before migration, run `node dist/tools/queueReview.js --preflight`.
3. Check totals and duplicate groups by direction and source ID.

| Exit | Meaning |
|---|---|
| 0 | No duplicate groups. Delivery may still be uncertain. |
| 1 | Inspection failed. |
| 2 | Conflicts block the unique index. Preserve both records for investigation. |

After migration, inspect up to 100 entries per page. The report omits bodies, arbitrary errors and credentials. Missing or malformed message IDs appear as null.

4. Run `node dist/tools/queueReview.js`.
5. Continue with `node dist/tools/queueReview.js --after <uuid>` using the returned `next` until null.

| State | Operator action |
| --- | --- |
| `pending` | Check throttling, database access and the retry window. The next retry can still deliver the message. |
| `in_flight` | A send is in progress or was interrupted. The bot may retry if it saved neither a link nor the destination ID. A duplicate is possible. |
| `receipt` | Verify the destination ID and mapping. The worker can retry linking until the attempt cap. Preserve a conflict for repair. |
| `terminal` | Review expiry, rejection or failed edits. Verify the source and destination before planning a repair. |

After add-on migration 00018, inspect threads with `node dist/tools/queueReview.js --threads`. Continue with `node dist/tools/queueReview.js --threads --after <uuid>`.

A reservation records that the bot is about to send. A receipt records the destination ID. Compare both thread IDs, direction and source. An `unknown` send may still be active. A replacement process may retry it immediately. If cleanup fails, the same process must wait more than five minutes to reuse the reservation. With a receipt and the same mapping, linking can finish without resending.

The tool cannot approve or perform repairs. See [channel delivery](design/relay-catch-up.md#channel-delivery) for scope and retention.

### History import results

On each apply pass the importer closes up to 100 failed thread jobs per link. All of these conditions must hold.

- The job has a Fluxer ID, `failingId = target` and the exact error `Unknown Channel`.
- The latest Discord snapshot omits the thread. Without a snapshot the importer waits.
- Public and private listings have no gaps for the parent. If the parent is unknown, any gap blocks closure.
- No active server sync mapping remains.

The job becomes `done` with the note `closed: the thread no longer exists`. It leaves the failed count and the retry queue. Server sync can still reset a job when it restores a copy. Other failures retain their usual retry behavior.

#### Skipped messages

Migration 00023 records up to 100 recent skips per job. Earlier lost reasons cannot be reconstructed. When the importer reverses a run of skips, it removes the corresponding records. When server sync resets a job, it clears that job’s skip records in the same transaction. There is no history status command. Run this read-only query on the bridge database to see recent skips.

```sql
SELECT j."guildLinkId", s."jobId", s."discordMessageId", s."skippedAt", s.reason
FROM addon_history_skips s JOIN addon_history_jobs j ON j.id = s."jobId"
ORDER BY s."skippedAt" DESC LIMIT 20;
```

#### Completion notices

The bridge sends one completion notice per result to the admin channel. A change in the copied, skipped, failed or closed count creates a distinct result.

**Warning.** Notices can repeat. The first completed pass after upgrade can repeat a previous result once. Earlier versions kept no delivery record. A crash or database failure after Discord accepts a notice but before the bridge saves its key can also repeat it. The importer retries failed notices on later passes and logs one warning per link and result per process.

### Unconfirmed history delivery

**Warning.** Identical posts can match the wrong message. A late response, an oversized attachment or a message outside the last 100 can lead to a second send. `!b sync history retry` restarts **all** failed jobs on the link, including uncertain sends.

After a timeout or server error the importer checks the last 100 destination messages. It uses an unclaimed message from the same webhook with matching text. If it knows when the attempt began, it ignores messages more than three minutes older, even for records without a text hash. If the lookup fails, the importer waits for another pass.

**Warning.** Add-on migrations can fail while chat continues. Keep older versions stopped. Investigate before restarting or use [coordinated recovery](#coordinated-backup-and-restore).

Migration 00020 adds optional attempt and outcome fields using the existing delivery index. It cannot reconstruct earlier sends. Rehearse the lock wait and [validation scan](https://www.postgresql.org/docs/16/sql-altertable.html) on restored data. The exclusive lock ends before validation. Once the columns commit, subsequent writes are protected. Keep the constraint comment so startup recognizes the change and resumes validation. An unrelated column with the same name stops migration.

<a id="enhanced-fluxer-access"></a>
## Fluxer database access

**Warning.** These are operator procedures for an approved maintenance window. They change Fluxer-side access. They are separate from normal application migrations.
The installer in this image grants five functions by default. Omitting `-v webhook_rotation=on` removes [rotation](#rotate-a-fluxer-webhook-token). Each run without `-v message_ownership=on` removes both ownership functions for **all registered servers**. Read the [ownership warning](#message-ownership) before opting in. Use the same option on every run to retain access.

1. Use a [dedicated unprivileged](installation.md#name-sync) `bananafederation_bridge` login. Give it no table access, ownership or role memberships.
2. Keep its password in a runtime secret.
3. Extract the installer into a private directory on the Docker host. The SQL must come from the same image that will run. Replace `<new-image>` with its immutable digest or local image ID. Stop if either command fails.

   ~~~sh
   sql_dir=$(mktemp -d)
   docker run --rm --network none --entrypoint cat <new-image> /app/deploy/fluxer-bridge.sql > "$sql_dir/fluxer-bridge.sql"
   ~~~

   Alternatively, set `sql_dir` to the absolute path of `deploy/` in a clean checkout of the exact commit used to build the image.

**Warning.** Keep bot tokens out of command lines, logs and reports. Use a trusted authenticated Fluxer client. Stop if either ID is uncertain.

4. Find the Fluxer server ID with `!b list` or the bridge logs.
5. Query Fluxer from a trusted host using Node 24 and a protected, read-only bot token file. Replace the API origin and file path.
6. Use the returned user ID for `bot_id`.

~~~sh
node --input-type=module -e '
import { readFileSync } from "node:fs";
const token = readFileSync("<token-file>", "utf8").trim();
const response = await fetch("https://<fluxer-host>/api/users/@me", {
  headers: { Authorization: "Bot " + token },
  redirect: "error", signal: AbortSignal.timeout(10000)
});
if (!response.ok) throw Error(String(response.status));
const { id } = await response.json();
if (typeof id !== "string" || !/^[0-9]{15,20}$/.test(id)) throw Error("Invalid ID");
console.log(id);'
~~~

7. Run the installer once per server as the Fluxer database owner using one of the two commands below. Replace the IDs and connection placeholders. If your login differs, add `-v bridge_role=<login>` to every installer run.

~~~sh
psql -X -h <host> -U <fluxer-owner> -d <fluxer-db> -v ON_ERROR_STOP=1 -v guild_id=111111111111111111 -v bot_id=222222222222222222 -f "$sql_dir/fluxer-bridge.sql"
~~~

If PostgreSQL is accessible only inside Compose, use this command instead. Put installer options before the input redirection.

~~~sh
docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <postgres-service> psql -X -U <owner> -d <database> -v ON_ERROR_STOP=1 -v bridge_role=<login> -v guild_id=<server-id> -v bot_id=<bot-id> < "$sql_dir/fluxer-bridge.sql"
~~~

Inside a registered server the bridge role can change the display name of any webhook-authored message without a user author, give webhook-owned threads to the registered bot and include older channel messages in search.

Rerunning updates that server's bot and preserves other servers. Additional channels, threads and hooks need no registration. Name sync skips unregistered servers and retries automatically. After restoring Fluxer's database from a dump, rerun the script for each linked server and restart the bridge.

### Name sync storage checks

Check the `[name-sync]` logs. A failed check stops name changes, thread transfers and changes to the earliest messages included in search. The relay and other modules continue. If the Fluxer database is down at startup, name sync still starts and schedules retries. The bridge logs each cause once until recovery. Database failures include the SQLSTATE or network error code when available. It checks at startup, after two minutes and then every minute while blocked. A successful check resumes work automatically.

| Log text | Operator action |
| --- | --- |
| `Fluxer installer version unknown (storage_contract missing)`, an invalid response or an older version than required | Re-run `deploy/fluxer-bridge.sql` from this release as the Fluxer owner with the correct login, server and bot. Keep the bridge login unprivileged. |
| `Fluxer's storage changed` | Review the named missing or extra column, type or primary key against the contract. Use a compatible bridge release before writing. Do not alter Fluxer's tables to bypass the check. |
| `Fluxer ownership layout mismatch` | Re-run the installer from the running image with `-v message_ownership=on`. Preserve rotation if needed. |
| `Fluxer database check failed` | Check availability, login settings and function permissions. Restore connectivity or the scoped grants. |
| `Fluxer storage check passed` | The check passed. Check the server registration if work still skips a link. |
| `Skipping Fluxer guild` | Register that server and bot with the installer. Other authorized links continue. |
| `Skipping link` with an invalid server ID | Correct the link’s Fluxer server ID. |

The check compares catalog metadata and, for ownership, the installer’s declared key and field lists. It cannot tell whether the stored fields still mean the same thing. Check how Fluxer identifies records, stores JSON and groups messages for search on Fluxer upgrades.

## Message ownership

**Warning.** With `-v message_ownership=on`, the bridge login can assign any eligible message posted through the bot’s webhook to any human member of the registered server.
Anyone who controls the bridge host can use its webhook tokens to post arbitrary text under a real member’s name and picture.
Fluxer's rows do not record the Discord author. The database cannot verify authorship. This is why ownership is off by default.
Protect the login even when the switch is off. Use a dedicated bot and webhook credentials.
Inform existing linked members before enabling this. They receive no further confirmation.

### What members should know

Share the [member guide](members.md#if-your-server-uses-message-ownership) before enabling transfers.

### Enable ownership

**Warning.** Two-way thread settings let a linked owner rename, archive, lock or tag a post on Fluxer and have the bot apply the change on Discord. This lets a member lock the Discord post through the bot even when they lack Discord’s moderator permission to lock it directly.

Check the bot’s Fluxer roles and parent forum or media channel overrides. The bot needs Manage Threads after the member takes ownership. Existing message-only transfers continue until you install post transfers.

**Warning.** Existing approvals can allow immediate changes. Keep global apply off until you verify backups and previews. Preserve `-v webhook_rotation=on` on every installer run if needed.

1. Complete [ownership setup](installation.md#message-ownership-optional) through the restart. Use lowercase `on` and the original role, server and bot arguments.
2. Run `!b sync status` on Discord to check direction, mode and the kill switch.
3. Check `[ownership] preview eligible=` in the logs. Repeated previews count the same messages. Use the bridge database for totals.

~~~sql
SELECT status, count(*), sum(eligible) FROM addon_ownership_jobs GROUP BY status;
~~~

4. Verify a [restorable backup](#coordinated-backup-and-restore) of Fluxer and the bridge, including transfer records.
5. Review all enabled features and already approved servers.
6. After approval, set `BF_ADDONS_ALLOW_APPLY=true`.
7. Run `docker compose up -d bananafederation`.
8. [Allow changes on the approved server](commands.md#server-sync).

| What to check | What happens |
|---|---|
| Transfers | Compare given, already and refused counts. Message refusals are final. Fluxer omits refused threads without a reason. For linked threads the bridge retries twice at least ten minutes apart. If bot ownership fails, post retries wait while messages continue. |
| Original poster (OP) | The bridge checks older and recent bot-owned posts whose first message belongs to the linked member. Unlinked posts stay with the bot. Only forum and media posts show OP. A database change sends no live event. Wait for a thread settings change or restart the Fluxer gateway, then reload clients. Reloading alone may show stale data. |
| Appearance | After reload, messages show the member’s Fluxer name and picture. The profile card and menu still show the bridge. Search lists the webhook until Fluxer rebuilds its index. The webhook can still edit or delete messages. |
| Stopping | Run `!b sync kill on` or disable `BF_ADDON_MESSAGE_OWNERSHIP` and recreate the service. A batch already running can finish, even after unlinking. The database keeps completed transfers. Opt-outs and unlinking stop future transfers. Relinking leaves past messages and posts with the original account. |
| Delays | Recent messages wait at least ten minutes. Members outside the server wait 24 hours for another check. Mode changes and lock timeouts skip a batch without counting a failure. |
| Database | Allow 10 seconds to connect, 15 per statement and 17 for the client response. Each ownership lock waits up to three seconds. Previews do not lock rows. |

### Upgrade or roll back post ownership

**Warning.** Deploy the target bridge image first. The previous image rejects the extended channel layout and pauses message transfers if you install the target SQL first.

For the psql blocks in this subsection, set `PGHOST`, `PGUSER` and `PGDATABASE` to the host, Fluxer owner and database above. Use the same role override on rollback.

Use verified local image references for `NEW_IMAGE` and `PREVIOUS_IMAGE`. Set `GUILD_ID` and `BOT_ID` to the registered Fluxer IDs. Run psql as the Fluxer owner. Repeat the installer command per server. Preserve any custom `-v bridge_role=...` and add `-v webhook_rotation=on` if rotation must remain enabled. Stop on any error.

~~~sh
BF_IMAGE="${NEW_IMAGE:?}" docker compose up -d bananafederation
docker compose logs bananafederation
~~~

Confirm the target image started and module migration `00022-thread-ownership` applied. Then install its SQL.

~~~sh
sql_dir=$(mktemp -d)
docker run --rm --network none --entrypoint cat "${NEW_IMAGE:?}" /app/deploy/fluxer-bridge.sql > "$sql_dir/new.sql"
psql -X -v ON_ERROR_STOP=1 -v guild_id="${GUILD_ID:?}" -v bot_id="${BOT_ID:?}" -v message_ownership=on -f "$sql_dir/new.sql"
~~~

**For rollback, resolve pending webhook rotations first.** Stop the bridge. If rotations are pending, [run recovery](#rotate-a-fluxer-webhook-token) with `--all --recover` using the current image. Confirm the `--all` preview shows zero pending rotations.

If you never enabled message ownership, you can run the previous image without changing the installer.

Otherwise, restore the previous installer before starting the previous image. The older installer leaves the post transfer and token rotation functions in place. Remove both as shown below. This removes their grants for all registered guilds. Transferred posts keep their owners.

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

**Warning.** Disabling the switch leaves the database grant in place. Dropping the functions affects every registered server.
Neither action reverses transfers. Back up the current functions, grants and server registrations before changing the installer.

1. Set `BF_ADDON_MESSAGE_OWNERSHIP=false`.
2. Restart the bridge.
3. Allow any in-flight batch to finish.
4. [Extract the installer from the image that will run](#enhanced-fluxer-access).
5. As Fluxer owner, repeat the psql command with the original role, server and bot arguments.
6. Omit `message_ownership` to remove both functions. Do not pass `off`.

For immediate withdrawal without reinstalling, run this as the Fluxer owner on the Fluxer database.

~~~sql
DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text, text, text[], boolean);
DROP FUNCTION bananafederation.give_messages_to_member(text, text, text[], text[], boolean);
~~~

If ownership is enabled while the function is absent, the bridge warns once per unchanged problem and skips transfers. Name, thread and search maintenance continue on a compatible layout.

### Manual reversal

**Warning.** Stop the bridge and Fluxer. Back up both databases. Rehearse on an isolated restore.
This procedure reverses message ownership only. It leaves post owners and their rights in place. Review `"threadOutcome"` against the backup separately. It cannot restore edits, deleted messages or a mirrored deletion.
Use a private working directory. Export the saved transfer records for the reviewed server link with psql on the bridge.
Replace the example UUID. Review `already` separately against pre-apply backups because a lost reply can produce that outcome.
Compare `refused`, `given` and `already` with the backup. If the bridge stopped before recording a transfer and the member linked another account, a refusal for the second account can hide a transfer to the first.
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

Keep those records so the bridge skips the reversed IDs. Remove the private export after verification.
Restart with ownership disabled. Verify webhook edits, author names and the author index before reopening traffic.

## Rotate a Fluxer webhook token

**Warning.** Disable automatic restarts. An idle process can have no open sessions and still cache the obsolete token. A concurrent webhook edit can restore the old key even after verification. Prevent edits until maintenance ends.

1. Stop the bridge with `docker compose stop bananafederation`.
2. Confirm it stopped with `docker compose ps`.
3. Close other bridge database clients.
4. Review Manage Webhooks access. Anyone with it can read replacement tokens.

**Warning.** HTTP checks put credentials in paths. Protect backups and logs. Disable database parameter logging, tracing and URL logging on the API and proxy. Use HTTPS for `--check-api` or expect `https_required`. Keep the bridge stopped until both databases agree. The tool checks for other database sessions only once. A cached token can break delivery until restart.

The tool replaces each selected Fluxer token once. The webhook keeps its ID and can still change earlier messages. Discord does not support this and the tool skips it. The tool checks all links and history jobs, even outside your selection. It updates matching records in one transaction. Without history tables it updates links alone.

Confirm the bridge has applied migration `00005-webhook-token-pending.js`. Take a [coordinated backup](#coordinated-backup-and-restore) with the bridge stopped.

5. As Fluxer owner, follow [enhanced Fluxer access](#enhanced-fluxer-access) using the running release’s SQL.
   Add `-v webhook_rotation=on` before `-f`. Retain `-v message_ownership=on` on **every** installer run if ownership is enabled.
   Each option applies to all registered servers. Omission withdraws that capability. Only lowercase `on` is valid.

### Preview and rotate

**Warning.** Never use the Fluxer owner login for this tool. Keep the service stopped during the backup. Do not run the simple backup restart step.

1. Supply the normal `BF_DB_*` settings and the dedicated **bridge login** in `BF_FLUXER_DB_*`.
2. Set `BF_FLUXER_API_URL` or use `BF_FLUXER_BASE_URL` with its derived `/api` path.
3. Preview exactly one selector. Replace the sample ID below.

   | Selector | Scope |
   | --- | --- |
   | `--webhook <id>` | One webhook in either store, including an import-only webhook. |
   | `--link <uuid>` | The webhook of that channel link. |
   | `--fluxer-channel <id>` | Link webhooks matching `channel_links."fluxerChannelId"` and import webhooks matching `addon_history_jobs."fluxerId"`. Archive thread IDs do not select the parent job. |
   | `--all` | All distinct webhook IDs. |

   `--fluxer-channel` matches a history job by its current target channel, which can differ from the channel its import webhook was created on; `--webhook` and `--all` are exact.

   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --webhook 333333333333333333
   ~~~

4. Read the summary before individual results. Recovery checks only IDs with a pending rotation. It counts distinct selected IDs (`webhooks`), IDs used by history (`history`), links (`links`), links sharing an ID with another link (`sharedLinks`), malformed credentials (`invalid`), pending rotations (`pending`) and disagreements (`conflicts`).
   For `credential_conflict`, reconcile the stored credentials and server references privately before retrying.
   Resolve pending writes before applying. Investigate invalid credentials separately.
5. Apply the same selection with HTTP verification.

   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --webhook 333333333333333333 --apply --check-api
   ~~~

**Warning.** Recovery writes immediately. Keep the bridge stopped. Never drop the rotation table while recovery is outstanding.

6. After an interruption or uncertain result, run recovery.

   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --all --recover
   ~~~

   Recovery opens a new connection to check pending IDs in `fluxer_webhook_rotations`. It saves a replacement if Fluxer accepts it and discards it if the old token still works. Unresolved pairs stay pending.

   Rotation locks the webhook from the first replacement write until Fluxer commits. Recovery holds the same lock during checks and cleanup. If the lock times out after three seconds (`55P03`), the pending row remains and the outcome is uncertain.
   Repeat the preview for all links. Confirm zero pending rotations and investigate each refusal.
7. As Fluxer owner, repeat the installer without `webhook_rotation` to remove access.
8. Preserve the ownership option if needed.
9. After resolving failures, run `docker compose start bananafederation`. Startup loads the current credentials.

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
| `rotated` | Both databases have the replacement token. With `--check-api`, old and random requests received matching rejection statuses and the replacement request returned 200 with the same ID. |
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
| `rotation_unavailable` | The role, installer or storage layout failed the capability check. | Check compatibility and grants. Run the installer from this image with `-v webhook_rotation=on`. |
| `credential_conflict` | References disagree on token or server. | Reconcile references privately before retrying. |
| `missing_guild` | No server resolved for the webhook. | Check server links and orphaned rotation rows. Restore the correct association. |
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
| `P0001` | The function rejected the request. | Check arguments and server registration. |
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

## Offline history repair

**Warning.** [Repair](design/history-rewrite.md) changes IDs and references in two databases that save changes separately. Stop both services and block other writers throughout maintenance. A session check only detects connections present at that moment. Never overwrite later activity. Stop if the layout, references or independent recovery evidence are uncertain.

1. Rehearse [coordinated restoration](#coordinated-backup-and-restore) on isolated data.
2. Validate the Fluxer build, migration markers, triggers, key encoding, search indexes and API behavior. The tool rejects unknown flags, a hidden or incompatible storage table, changed column types and changed primary keys.
3. Supply [both database connections](configuration.md#file-settings-and-modes) in an isolated shell. Set `BF_FLUXER_APP_ID` to the bot user ID.
4. Preview with `node dist/tools/historyRewrite.js`. Compare counts, links, permissions, webhook ownership, file hashes, replies and search with the original inventory. Preserve the private file list and delivery IDs.
5. Test API reads, attachments, replies, pins, search, edits and deletion rights before approving a production pause, backup and rollback plan.

**Warning.** Every `--apply` mode requires Fluxer owner credentials. Give them only to this offline process. Review skipped threads even if other moves succeed.

| Approved operation | Command and checks |
|---|---|
| Move channel messages | Run `node dist/tools/historyRewrite.js --apply`. The webhook must match. Recovery checks the replacement ID and channel. |
| Lower search buckets | Run `node dist/tools/historyRewrite.js --buckets --apply` before rebuilding search. Only the affected server’s search entries are invalidated. |
| Move threads | Follow the file procedure below first. Each thread needs an active link created by server sync, matching parent, server and webhook. The move updates replies and references too. |

### Prepare thread files

**Warning.** Stop both services before applying changes. Copy attachment objects before moving threads or their links will break. Keep the API isolated from writes during file preparation.

1. Preview with `node dist/tools/historyRewrite.js --threads`.
2. Save the private manifest with `node dist/tools/historyRewrite.js --thread-files > moves.jsonl`.

**Warning.** A failed listing can leave a partial manifest. Stop on any nonzero exit.

3. Copy `deploy/copy-thread-files.mjs` from the matching checkout into Fluxer's API container. The bridge image omits it.
4. Supply the protected manifest there.
5. Run `node copy-thread-files.mjs < moves.jsonl` inside that container.
6. Verify the copied objects against the manifest.
7. Stop the API container.
8. Run `node dist/tools/historyRewrite.js --threads --apply` only after verification.

### Thread move results

| Result | Meaning |
|---|---|
| `movable` and `moved` | Both previews and real runs count valid plans. Only completed moves count as moved. Check `OLD_THREAD_IDS`. A conflict in a member’s channel settings blocks that thread. Otherwise the settings follow the thread. |
| Skipped IDs | Both modes log IDs and count reasons. The tool continues after thread data errors. Any failed thread causes exit 1 after the summary. |
| `stopped` is true | Connection loss, timeout or authentication failure stops the run immediately with exit 1. |
| Interrupted commit | The tool checks the affected database once on a fresh connection. A confirmed Fluxer change counts as moved. The tool reverses the bridge change only if Fluxer rolled back. |
| `THREAD_REVERSAL_FAILED` | The tool increments `reversalFailures`. [Check both databases](#thread_move_uncertain) before retrying. |

### THREAD_MOVE_UNCERTAIN

**Warning.** Keep both services stopped and prevent all other processes from writing. Wait for the failed sessions to finish. Never reverse a move based on a log line alone.

`THREAD_MOVE_UNCERTAIN old=<id> new=<id>` means the connection failed during commit and one fresh read could not establish the result. The tool leaves the records alone, increments `uncertain`, stops and exits 1. Use the same checks after `THREAD_REVERSAL_FAILED`. The database may have completed the reversal even if its reply never arrived.

1. Set the psql variables `old` and `new` to the logged IDs in each session.
2. Set `link` to the verified server link UUID on the bridge.
3. On Fluxer, run this read-only query. Planning uses the same `thread_state` rows in `public.fluxer_kv`.

   ```sql
   SELECT row_data->'thread_id'->>'value' AS id
   FROM public.fluxer_kv
   WHERE table_name = 'thread_state'
     AND row_data->'thread_id'->>'value' IN (:'old', :'new');
   ```

4. On the bridge, read the mapping for the Discord thread.

   ```sql
   SELECT id, "fluxerId" AS id_in_fluxer
   FROM public.addon_object_map
   WHERE kind = 'thread' AND state = 'active' AND "createdBySync"
     AND "guildLinkId" = :'link' AND "discordId" = :'new';
   ```

5. Require exactly one row from each query. Check the affected messages against the pre-run inventory. Use the following decision table only if the message IDs agree with each side’s mapping.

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

4. Compare all returned IDs and counts with the inventory.
5. Run `ROLLBACK;` on any mismatch.
6. Run `COMMIT;` only if every check passes.
7. Repeat both read-only checks. Preview with `--threads` before retrying.

## Archive

### Historical archive reconciliation

**Warning.** Rechecking older messages can delete local messages and unshared files, even in read-only or dry-run mode. Rehearse on an isolated copy and keep a coordinated backup. For inspection alone use the [integrity check](#archive-integrity-check).

1. Check the volume, single archive process, server link, Discord channel list, exclusions and access to history and message content.
2. Set `BF_ARCHIVE_RECONCILE_CHANNELS` to up to 50 exact Discord channel or thread IDs separated by spaces or commas. A parent does not select its threads. Wildcards do not work.
3. Run `docker compose up -d bananafederation`.
4. Check the archive log for reviews, confirmed removals and delays. Confirm each selected channel appears in the saved Discord list and reaches `current`. An idle process proves nothing about missing, excluded, forbidden or failed targets.
5. Compare with an independent inventory and check for file problems. Finishing a pass only means the bridge reached the saved upper ID. It cannot detect events Discord omitted.

To stop reviews, clear the setting and run `docker compose up -d bananafederation` again. Progress stays saved. Earlier changes remain.

| Question | Answer |
|---|---|
| Which channels qualify? | Archived threads with a known parent qualify even without recent messages. Channel, parent and category exclusions take priority. Permissions and per-parent limits can leave gaps. The bridge reads progress in groups of 2,000 and rejects more than 100,000 targets per server. |
| What changes? | Only the local archive changes. The bridge never posts, reopens threads, edits Discord or changes Fluxer messages during review. It saves progress and file references together before removing files. Migration 00019 adds four progress fields and needs a table lock even with an empty list when add-ons run. |
| What proves deletion? | Only Discord’s direct 404 Unknown Message response counts. Short or empty pages, generic 404s, inaccessible channels and malformed responses do not. Conflicts or missing text and attachments without an edit stop progress. Opt-outs and earlier redactions take priority. |
| How much gets checked? | Each pass uses the last ID saved by the regular archive scan as its upper bound. After regular work the bridge checks one page of up to 100 IDs in numeric order and looks up at most five missing messages individually. Busy archives may wait. |
| When does it retry? | The 20-second request budget can stretch during client, database or disk waits. Temporary errors delay retries by 1, 2, 4 and 8 minutes. The fifth failure, other errors and completed reviews delay the next check at least 24 hours. |
| What about files? | The bridge registers missing references for separate retries. After HTTP 403 or 404 it requests a fresh file URL. It stops after five failures. Comparing messages cannot recover unavailable files or detect every damaged file. Live updates and regular scans run independently. |

Use [coordinated recovery](#coordinated-backup-and-restore) for earlier data. Reapply deletions and opt-outs before showing it.

### Archive integrity check

**Warning.** Use an isolated, immutable restore of the BananaFederation PostgreSQL database and its matching archive volume. Stop all writers before taking the pair. Concurrent changes can invalidate counts. Keep the original backup intact. The command reads private data and may scan every message and file.

Use a clean environment without bot tokens. Supply `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` for read-only access to the restored database. Set `BF_DB_PORT` if it differs from 5432.

1. Mount the archive read-only at an absolute path without symbolic links.
2. Set `BF_ARCHIVE_DIR` to the directory containing `files/`.
3. Run `node dist/tools/archiveVerify.js` from the matching build. It starts no bot and cannot migrate, delete or repair data.
4. Save the JSON report and exit status.
5. Compare message, reference and distinct file counts with the independent inventory and recovery point. Two empty stores can agree.

**Warning.** Investigate all discrepancies before release. Keep personal data isolated until deletions and opt-outs are current.

| Exit | Meaning |
| --- | --- |
| 0 | All checks passed within the requested scope. |
| 1 | Inspection incomplete. Check settings, schema, access, timeouts and snapshot stability. |
| 2 | Inspection completed with findings. Pending, failed or unavailable files also produce this result. |

The catalog check counts incomplete files, invalid metadata, opt-out conflicts, missing references, stale attachments and conflicting attachment sizes. The file check compares stored sizes and SHA-256 digests with regular files under `files/ab/<digest>`. Multiple references can share one blob. Shared stickers can survive deletion of their original message. Unexpected entries, unsafe sizes and unreferenced files require review. Never delete a file solely because of a report.

Use `node dist/tools/archiveVerify.js --prefix ab` for one lowercase hexadecimal shard. Only the blob totals and disk scan narrow to that shard. Message and file row checks still cover the database. A single shard cannot establish a full restore.

| Check | Limit |
|---|---|
| Query | 30 seconds per statement and 5 seconds per lock |
| Scan | 24 hours, checked between operations |
| File | 10 minutes and 1 GiB per blob |
| Directory | One million entries |

Blocked filesystem calls can exceed these deadlines.

#### Writer requirements

Allow one trusted writer on a private volume. Protect its parent directories from concurrent modification. The writer rejects redirected directories. Within one process, it handles one operation at a time for each file hash. It queues page reads and detected edits or deletions separately for each channel.

For each page or detected edit, the writer saves message and file records in one database transaction. Downloads can finish later. Cleanup starts after the transaction commits. A crash can leave files that no record points to. If a page is malformed, the scan stops advancing at that page.

Check failed channels and retry queues separately. The inspection cannot find Discord messages or events missing from both copies. It does not check backup retention, saved member details, temporary files or objects stored in Fluxer.

## Dashboard link operations

See [dashboard permissions and cleanup](dashboard.md#who-can-do-what) and [chat commands](commands.md).

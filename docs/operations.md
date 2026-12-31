# Operating BananaFederation

Run one bridge per installation. Test each image on an isolated copy before production.

## Find your task

Use the [installation shell](installation.md#choose-one-postgresql-setup) for Compose commands. Replace placeholders in angle brackets.

| Task | Where to start |
|---|---|
| Change what the bridge can do | [Feature permissions](#write-boundaries) |
| Change versions | [Upgrade](#upgrade-to-a-new-image) or [roll back](#roll-back) |
| Protect or recover data | [Back up and restore](#coordinated-backup-and-restore) |
| Respond to an alarm | [Troubleshoot](#troubleshoot) or [check readiness](#diagnostics) |
| Investigate missing messages | [Pending sends](#queue-inspection) or [history imports](#history-import-results) |
| Set up or fix name sync | [Fluxer database access](#enhanced-fluxer-access) |
| Give members control of their posts | [Message ownership](#message-ownership) |
| Replace a leaked token | [Webhook rotation](#rotate-a-fluxer-webhook-token) |
| Restore message dates or repair threads | [Offline history repair](#offline-history-repair) |
| Check archived messages or files | [Archive](#archive) |
| Move idle voice members on Fluxer | [AFK mover](#afk-mover) |
| Manage links | [Dashboard](#dashboard-link-operations) |

<a id="write-boundaries"></a>
## What each feature can change

Check this table before you enable an **add-on**, an optional bridge feature.
A **dry run** previews server changes. **Apply** lets the bridge make them if both the server and `BF_ADDONS_ALLOW_APPLY` allow it.
**Read-only** overrides both. The [Discord command](commands.md#server-sync) `!b sync kill on` forces read-only for that server.

**Warning.** No mode isolates a test or restored installation. Block production chat, webhooks and databases before startup. Never mount production credentials in a test.

| Feature | What can change | How to stop it |
|---|---|---|
| Base relay | Webhooks let the bridge post in a channel. It links copies, mirrors edits and deletes, and retries failures. | Unlink the channel or stop the bridge. |
| Server sync | Apply can change Fluxer roles, permissions, channels, emoji and stickers. | Pause with `!b sync kill on`. |
| Threads and pins | Even in preview, the bot copies thread messages and pins. Apply syncs [thread settings](design/two-way-thread-settings.md) both ways. | Run `!b sync mode read-only`. |
| Reactions | Even in preview, the bot adds one reaction per original emoji. | Use read-only mode. |
| History | Apply publishes older Discord messages and later changes on Fluxer. | Switch to dry run. |
| Account linking | Members link accounts by private message. Apply can change nicknames, roles, bans and timeouts. | Pause server changes. |
| Archive | Every mode saves Discord content locally. Personal details can survive text removal. | Disable archiving. Protect files and database together. |
| Name sync | Apply renames webhook messages, gives webhook threads to the bot and includes older messages in search. | Pause server changes. |
| Message ownership | Apply can give Discord messages and posts to linked Fluxer members. | Pause server changes or [withdraw database access](#disable-ownership-or-roll-back-the-installer). |
| AFK mover | Apply can move idle Fluxer voice members to one channel, once `BF_AFK_DRY_RUN=false`. | Pause server changes or set `BF_AFK_DRY_RUN=true`. |
| Offline tools | Separately authorized tools can change both databases. Rehearse in isolation. | Stop the tool. Server switches have no effect. |

**Catch-up** finds messages missed during downtime. Add-on switches leave chat, commands, health checks and the dashboard running.
Name sync refreshes recent messages by changing only their flags. It cannot assign authorship.

Before approval, check existing objects, exclusions, access overrides and deletions. Compare role mappings and overrides with current permissions.
For imports, check exclusions, mentions, opt-outs and threads left open after failures.
Before disabling linking, check pending role removals on every server linked at unlinking.

## AFK mover

The AFK mover moves idle members of one linked Fluxer community to a voice channel that you choose.
Fluxer's own AFK timer runs in each person's app. On LiveKit voice servers it can move people who stream or watch a stream.

### Who is moved

The bridge moves a member only if all of these stay true for the whole timeout:

- The member is muted or deafened, by themselves or by a moderator.
- The member does not stream and does not use a camera.
- The member does not watch a stream.

Any break starts the timer again. Joining or changing a voice channel also starts it again.
A member with several connections counts as idle only if every connection is idle. A move takes all their connections along.
The bridge never moves bots, members in the AFK channel, stage channels or members in `BF_AFK_EXCLUDE_CHANNELS`.

### Limits

- The bridge cannot see speech or computer activity. An unmuted person who walks away stays where they are.
- A muted person who only listens is moved.
- While the bridge is down, nobody is moved. After a restart or reconnect, every timer starts again.
- The bridge sees only voice channels where it has View Channel. It does not know about connections in other channels.
- One bridge serves one AFK channel, so it covers one community.

### Set up the AFK mover

**Warning.** Apply mode also lets server sync and other enabled add-ons make changes. Review [what each feature can change](#write-boundaries) before you select it.

1. Create or choose an ordinary Fluxer voice channel for idle members. Do not use a stage channel or a peer-to-peer channel.
2. Give the bridge bot Move Members in the community.
3. Give the bot View Channel and Connect in the AFK channel.
4. Give the bot View Channel in every voice channel that it must watch.
5. Set `BF_ADDONS_ENABLED=true`, `BF_ADDON_AFK_MOVER=true` and `BF_AFK_CHANNEL_ID`.
6. Keep `BF_AFK_DRY_RUN=true`. Recreate the service.
7. Look for `[afk-mover] Started.` in the log.
8. For a few days, compare each `[afk-mover] Dry run: would move member` line with what the member did. The line repeats after each timeout while the member stays idle.
9. Check that no line names a member who streamed or watched a stream.
10. Set `BF_ADDONS_ALLOW_APPLY=true`. On Discord, run `!b sync mode apply`. This command needs server sync.
11. In the Fluxer community settings, select "No AFK channel". Until you do, Fluxer apps can still move people, and the bridge logs a warning.
12. Set `BF_AFK_DRY_RUN=false`. Recreate the service.

To go back, set `BF_AFK_DRY_RUN=true` or `BF_ADDON_AFK_MOVER=false`, recreate the service and select the AFK channel in Fluxer again. `!b sync kill on` stops the moves at once, together with other server changes.

### AFK mover problems

| Log line | What to do |
|---|---|
| `not moved: MISSING_PERMISSIONS, HTTP 403` for one member | Check permissions in the AFK channel. The bridge tries again after a full timeout. |
| `refused 3 moves in a row` | Check the permissions in steps 2 and 3. The bridge pauses for one minute, then longer each time, up to one hour. |
| `VOICE_MOVE_P2P_CHANNEL` | Fluxer does not move people into a peer-to-peer channel. Choose another AFK channel. |
| `BF_AFK_CHANNEL_ID is not a Fluxer voice channel` | Correct the ID. |
| `in a community without a link` | [Link the community](commands.md#link-two-servers) first. The kill switch belongs to that link. |
| `had an unknown format` | Fluxer changed its voice data. The bridge does not move these members. Check the [compatibility list](compatibility.md). |

## Upgrade to a new image

For a first migration, see [Get started](../README.md#get-started). Run [offline history repair](#offline-history-repair) before upgrading Fluxer.
Before you upgrade Fluxer, check that the new release is in the [compatibility list](compatibility.md).

**Warning.** Startup can change the database and send missed messages. Save the old image reference first. For ownership upgrades, follow the [special startup order](#upgrade-or-roll-back-post-ownership).

1. Pin the [verified image](installation.md#container-images) in your deployment shell.
   ~~~sh
   export BF_IMAGE='<tagged-image>@sha256:<digest>'
   ~~~
2. [Back up the installation](#coordinated-backup-and-restore) and leave it stopped.
3. Pull the image.
   ~~~sh
   docker pull "$BF_IMAGE"
   ~~~
4. Complete any [risky upgrade checks](#candidate-upgrade) the release notes require.

**Warning.** Backups and long transactions can block the [00004 index build and cleanup](#message-link-index). Rehearse on restored data first. Finish backups and long transactions before startup.

5. Start one bridge.
   ~~~sh
   docker compose up -d bananafederation
   ~~~
6. Check the logs for `Database migrations up to date.` and, if add-on migrations ran, `[addons] Applied migrations:`.
   ~~~sh
   docker compose logs bananafederation
   ~~~
7. Check [readiness and add-on health](#diagnostics).
8. Check [history notices](#history-import-results) separately.
9. Save the same image reference in your deployment configuration for future starts.

If checks fail, [investigate](#troubleshoot) before you resume traffic.

<a id="candidate-upgrade"></a>
### Before a risky upgrade

[Rehearse on a restored copy](upgrade-checks.md) if the release notes flag a risk.

### Message link index

Base migration 00004 indexes `message_links."channelLinkId"` to speed up channel removal. It manages its own transaction and allows writes during both [index scans](https://www.postgresql.org/docs/16/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY).

1. Follow the [single-bridge startup and log checks](#upgrade-to-a-new-image).
2. If startup stops, identify the cause before restarting.

| Result | What happens next |
|---|---|
| Invalid index | The bridge tries to remove it immediately. It retries cleanup on restart. |
| Lock timeout | Wait for blocking transactions to finish. |
| Statement timeout | Check table size and build time. The [same limits](upgrade-checks.md#database-changes) apply on every attempt. |
| Existing index | The bridge keeps a valid match. Investigate a conflicting definition. |

### Roll back

Use the saved image and pre-upgrade backup to return to the previous release. For post ownership, check the [installer rollback order](#upgrade-or-roll-back-post-ownership) first.

**Warning.** No command undoes migrations. A restore replaces live data. Keep both versions stopped until you reconcile later activity, delivery records, deletions and privacy choices. Never let an older bridge retry unresolved sends.

1. Stop the bridge.
   ~~~sh
   docker compose stop bananafederation
   ~~~
2. Save and reconcile activity since the backup.
3. Resolve [pending rotations](#rotate-a-fluxer-webhook-token) with the current image.
4. Select the saved image.
   ~~~sh
   export BF_IMAGE='<previous-image-with-digest>'
   ~~~
5. [Restore the pre-upgrade dump](#restore-a-backup) into the **production database** with matching files and grants.
6. After independent verification, start one instance.
   ~~~sh
   docker compose up -d bananafederation
   ~~~
7. Repeat the [upgrade checks](#upgrade-to-a-new-image) from the log check onward.

<a id="coordinated-backup-and-restore"></a>
## Back up and restore

Use a simple backup for the bridge alone. If you use the archive or Fluxer database, start with a [coordinated backup](#coordinated-backup-for-archive-and-fluxer-features).

### Simple backup

Save the database and files together before maintenance. Use a backup login.

**Warning.** Backups contain private messages and credentials. Output redirection overwrites files. Use an empty private directory on encrypted storage. Stop on errors.

1. Stop the bridge.
   ~~~sh
   docker compose stop bananafederation
   ~~~
2. Dump external PostgreSQL from a trusted host.
~~~sh
pg_dump -h <host> -U <backup-login> -d <bridge-database> -Fc -f bridge.dump
~~~

For bundled PostgreSQL, use this instead.

~~~sh
docker compose exec -T postgres pg_dump -U postgres -d bananafederation -Fc > bridge.dump
~~~
3. Copy the stopped service’s configuration.
   ~~~sh
   docker compose cp -a bananafederation:/config ./config-backup
   ~~~
4. If you mount the archive at `/archive`, copy it too.
   ~~~sh
   docker compose cp -a bananafederation:/archive ./archive-backup
   ~~~
5. Verify the dump and files with an [isolated restore](#restore-a-backup).
6. Only for a backup alone, resume the bridge. Leave it stopped during maintenance.
~~~sh
docker compose start bananafederation
~~~

### Restore a backup

Use a separate PostgreSQL server for a rehearsal or inspection. Block external traffic before starting restored software.

**Warning.** Restore drops and recreates the named database. Production loses all later writes. Confirm host, database, date and roles. Disconnect other clients. Keep the original backup intact.

1. Restore the original roles and grants from protected backups.
2. As an administrator connected to a different database, run the command for your setup.
   ~~~sh
   # External PostgreSQL
   pg_restore -h <restore-host> -U <admin> -d postgres --clean --if-exists --create --exit-on-error bridge.dump
   # Bundled PostgreSQL in the isolated Compose project
   docker compose exec -T postgres pg_restore -U postgres -d postgres --clean --if-exists --create --exit-on-error < bridge.dump
   ~~~
3. Create the stopped bridge on fresh storage.
   ~~~sh
   docker compose up --no-start --no-deps bananafederation
   ~~~
4. Restore the configuration.
   ~~~sh
   docker compose cp -a ./config-backup/. bananafederation:/config
   ~~~
5. Restore any archive files.
   ~~~sh
   docker compose cp -a ./archive-backup/. bananafederation:/archive
   ~~~
6. Verify UID 1000 access and [archive contents](#archive-integrity-check) before allowing traffic.

### Coordinated backup for archive and Fluxer features

Keep the bridge, Fluxer and file stores at the same recovery point. The **queue** lists sends awaiting delivery or repair. Neither an empty queue nor a clean archive proves complete recovery.

1. Assign an owner and set limits for lost time and recovery duration.
2. Set alerts for missed backups and overdue restore tests.

**Warning.** [Catch-up](design/relay-catch-up.md) misses events. [Retry records](design/relay-catch-up.md#channel-delivery) can lose text. For zero loss, pause activity at its source or independently record every event and file through the last write. Include edits, deletes, opt-outs and pending deliveries. Stop if evidence is missing.

3. Stop archive jobs and maintenance tools.
4. Pause Fluxer changes.
5. Follow [simple backup](#simple-backup) through the file copies.
6. Record the final sequence for each source and partition.
7. Capture matching Fluxer database and object backups with migration records, roles, grants, recovery logs and configuration.
8. Record file counts, sizes, SHA-256 hashes, versions, approved scope and restore order.
9. Store encryption and signing keys in secret storage.

**Warning.** A local snapshot can fail with the original. Keep a separately protected copy off-host.

10. Encrypt and replicate the backup off-host with separate access controls.
11. Verify the remote digest, backup time and age.
12. [Restore](#restore-a-backup) both databases in isolation before matching objects and archive volumes.
13. After a Fluxer restore, [register each linked server again](#enhanced-fluxer-access) before restarting with matching applications and disposable test credentials.
14. Compare row counts, keys, links, migrations, delivery IDs and unfinished jobs.
15. Check every file hash and look for missing or unreferenced files.
16. Verify conversations, timestamps, replies, pins, post owners and search through the isolated API.
17. Record elapsed time, possible losses, differences and acceptance criteria.

**Warning.** A restore can expose deleted content. Reapply later deletions and opt-outs before anyone can read it.

18. Reopen access only after the checks pass.

<a id="diagnostics"></a>
## Monitor

Check readiness for relay outages. Check add-on metrics separately even if chat works. Restrict logs to operators.

<a id="readiness-and-degraded-operation"></a>
### Health endpoints

Use `/readyz` for alerts and `/livez` to check the process. Compose keeps `BF_METRICS_PORT` private by default.

**Warning.** The health and metrics port has no authentication. Do not publish it to the internet. Let only your monitoring system reach it.

1. From the Docker host, check readiness. Replace 9091 if you changed the default port.
   ~~~sh
   docker compose exec bananafederation node -e "fetch('http://127.0.0.1:9091/readyz').then(r=>{console.log(r.status);process.exit(r.status===204?0:1)})"
   ~~~
2. Expect 204. For 503, check the causes below and [troubleshoot](#troubleshoot).

| Path | Answer | Use |
| --- | --- | --- |
| `/livez` | HTTP 204 means the process can answer. | Never restart solely for a platform outage. |
| `/readyz` | The bridge returns 204 when ready and 503 otherwise. | Alert on 503 outside startup and add-on shutdown. |
| `/metrics` | The bridge reports Prometheus metrics. | Configure collection as described in [Metrics](#metrics). |

Expect 503 during startup, add-on shutdown, bot disconnects, Fluxer API blocks and failed or stale database checks.
The endpoints accept GET and HEAD. Other methods return 405. Unknown paths return 404.
They report saved state without querying PostgreSQL or the platforms.

The bridge samples every 30 seconds without overlap. It checks that PostgreSQL accepts writes and allows inserts and deletes on the message link table without changing rows.
It rejects future results and results at least 90 seconds old. A pass cannot prove webhook access or complete delivery.

### Fluxer reconnects

If Fluxer stays offline, check the logs. The bridge checks its connection every 30 seconds.

| When | What the bridge does |
|---|---|
| API check fails | With `BF_FLUXER_HEALTH_URL`, failures count toward reconnects. Without it, the bridge only warns, at most once every ten minutes. |
| API check hangs | Only one runs at a time. Without a health URL, reconnects still work. |
| Five consecutive failures | The bridge reconnects. |
| Three reconnects fail to help | Five more failures start a 20-minute wait. |
| Login or disconnect fails | The bridge waits 20 minutes. |
| Fluxer blocks the bot | Failures still count. The first failure after the block can trigger a reconnect. |
| Login succeeds | The bridge clears failures. |
| Connection recovers | The bridge cancels retries. Shutdown prevents another login. |

### Metrics

Use `/metrics` for Prometheus process metrics and the readings below. Check the enable flags first.

| Metric | Meaning |
|---|---|
| `bananafederation_relay_ready` | 1 when base relay dependencies are ready |
| `bananafederation_database_ready` | 1 when the base database probe is fresh and available |
| `bananafederation_database_success_timestamp_seconds` | Last successful base database sample |
| `bananafederation_addons_enabled` | 1 when add-ons are configured |
| `bananafederation_addons_database_ready` | 1 if add-on startup migrations succeeded |
| `bananafederation_addons_degraded` | 1 for startup, sampling, history or archive failures or a feature stopped after an error |
| `bananafederation_addons_sample_timestamp_seconds` | Last successful add-on recovery sample |
| `bananafederation_history_unfinished` | Messages awaiting confirmation, including active sends |
| `bananafederation_history_failed` | Failed history jobs |
| `bananafederation_archive_blocked` | Failed or forbidden archive channels |
| `bananafederation_archive_file_problems` | Failed or unavailable archive files |
| `bananafederation_queue_enabled` | 1 if the retry queue is enabled |
| `bananafederation_queue_sample_timestamp_seconds` | Last successful queue sample |
| `bananafederation_channel_recovery_enabled` | 1 if channel catch-up is enabled |
| `bananafederation_channel_recovery_sample_timestamp_seconds` | Time of the last channel catch-up result |
| `bananafederation_queue_oldest_seconds` | Age of the oldest unresolved queue entry in seconds |
| `bananafederation_queue_review` | Rejected, expired or exhausted queue entries |
| `bananafederation_channel_recovery_failures` | Failed reads and deliveries in the last channel scan |
| `bananafederation_channel_recovery_pending` | Incomplete channel directions in the last scan. It shows -1 when unavailable |
| `bananafederation_channel_recovery_success_timestamp_seconds` | Time of the last complete channel scan |
| `bananafederation_discord_up` | 1 if the Discord bot is healthy, 0 otherwise |
| `bananafederation_fluxer_up` | 1 if the Fluxer bot is healthy, 0 otherwise |
| `bananafederation_health_ping_ms` | Each bot’s round-trip time in milliseconds |
| `bananafederation_messages_relayed_total` | Messages successfully relayed by direction |
| `bananafederation_message_relay_errors_total` | Message relay errors by direction |
| `bananafederation_typing_sent_total` | Successful typing sends by direction |
| `bananafederation_typing_throttled_total` | Throttled events by direction |
| `bananafederation_afk_moves_total` | AFK moves by outcome: `moved`, `dry_run` or `failed` |

| Reading | How to interpret it |
|---|---|
| Typing | Counters appear after the first event. A cached missing link delays typing up to 30 seconds. Live Fluxer delivery to bots remains unverified. |
| Connections | Both gauges work without [health URLs](configuration.md#monitoring-and-fluxer). Fluxer stays down until it reconnects. |
| Health URLs | The last successful platform check must be under 90 seconds old. The monitor’s response counts separately. |
| Monitor limits | The bridge allows one check per client, five seconds and 16 KiB decoded. It rejects redirects. |
| Add-ons | Check enabled features before migrations. Chat can work while add-ons fail. |
| Recovery counts | All four read -1 when add-ons are off or the sample failed, is missing or is at least 90 seconds old. Otherwise counts include records from disabled features. |
| Recovery queries | The bridge allows three seconds per query. Unfinished sends may still be active. |
| Times | Success times start at zero. Add-ons retain the last successful reading. |
| Queue | Compare sample age with the retry interval. |
| Catch-up | Every scan updates the result time. Only complete scans update the success time. |

### Example monitoring rules

The [six warnings](examples/bananafederation.rules.yml) cover missing or unavailable relay targets, degraded add-ons, outstanding deliveries, stale queue samples, delayed work and incomplete recovery.
They assume `job="bananafederation"` and `owner="bridge-operator"`.

**Warning.** Alerts cannot guarantee recovery. The alert fires once the oldest entry exceeds two minutes for a full minute. Allow for evaluation and notification delays so someone sees it before messages expire (five minutes by default).

1. Adjust routing and thresholds to your collection, queue processing and recovery intervals.
2. With the test image cached locally, check the rules from the repository root.
   ~~~sh
   timeout 30 docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules --entrypoint /bin/promtool prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996 check rules bananafederation.rules.yml
   ~~~
3. Run the [rule tests](examples/bananafederation.test.yml).
~~~sh
timeout 30 docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules --entrypoint /bin/promtool prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996 test rules bananafederation.test.yml
~~~

Expect both commands to exit successfully. Neither installs rules.

## Troubleshoot

Match the alarm to a row below. Check the [latest readings](#metrics) before acting.

| Signal | First response |
| --- | --- |
| `bananafederation_addons_degraded` is 1 | Check startup logs, sample age, missing or paused features and the three counts below before resuming. |
| Import or archive failures | Check `bananafederation_history_failed`, `bananafederation_archive_blocked` and `bananafederation_archive_file_problems`. Read [duplicate risks](#unconfirmed-history-delivery) before retrying imports. |
| Copies remain after a purge | The bot deletes one at a time. Check logs and destination permissions. Failed deletes keep their links without retries. |
| `bananafederation_channel_recovery_failures` above zero | Check readiness, permissions, API blocks, malformed results and database writes. Failed reads leave coverage unknown. |
| `bananafederation_channel_recovery_pending` stays high | Compare scans for full pages and link limits. Check whether waiting messages will age out. |
| `bananafederation_channel_recovery_success_timestamp_seconds` stale or zero | Check scan activity, configuration and bot connections. Zero means no complete scan since startup. Complete scans can include queued work. |
| `bananafederation_queue_oldest_seconds` rising or `bananafederation_queue_review` positive | Both start at -1. If a destination ID exists, repair the link before considering another send. |
| Message expired | Verify source and destination again. |
| Archive backlog or low space | Check the volume, space reserve and failed downloads. [Verify file hashes and references](archive-operations.md#archive-integrity-check). Reapply removals on restore. |
| Server sync reports differences or loses access | Check the saved plan, snapshot age, bot permissions, exclusions and who controls each object. Switch to dry run if ownership is unclear. |

### Queue inspection

Use this read-only check before migration or when a send stalls. It reads exported settings and opens only the bridge database. It starts no bots or migrations.

**Warning.** IDs can reveal private messages. Keep output private. Use a snapshot isolated from all writers for a consistent list. An interrupted send can look active. Never requeue or delete an unknown entry. Do not disable the queue or downgrade until you resolve outstanding work.

1. Export `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE` or `BF_DB_PASS` for a read-only account. The port defaults to 5432. No bot tokens are necessary.
2. Before migration, check for duplicates.
   ~~~sh
   node dist/tools/queueReview.js --preflight
   ~~~
3. Check totals and duplicate groups by direction and source ID.

| Exit | Meaning |
|---|---|
| 0 | The tool found no duplicates. Delivery may still be uncertain. |
| 1 | Inspection failed. |
| 2 | Conflicts block the unique index. Preserve both records for investigation. |

A **reservation** records an intended send. A **receipt** records the destination ID.
After migration, each page shows up to 100 entries. Reports omit bodies, arbitrary errors and credentials. Missing or malformed message IDs appear as null.

1. Read the first page.
   ~~~sh
   node dist/tools/queueReview.js
   ~~~
2. Use the returned `next` UUID until `next` is null.
   ~~~sh
   node dist/tools/queueReview.js --after <uuid>
   ~~~
3. For threads after add-on migration 00018, start a separate list.
   ~~~sh
   node dist/tools/queueReview.js --threads
   ~~~
4. Continue with its own `next` UUID.
~~~sh
node dist/tools/queueReview.js --threads --after <uuid>
~~~

| State | Operator action |
| --- | --- |
| `pending` | Check throttling, database access and the retry window. The next retry can still deliver the message. |
| `in_flight` | A send is in progress or was interrupted. The bot may retry if it saved neither a link nor the destination ID. A duplicate is possible. |
| `receipt` | Verify the destination ID and mapping. The worker can retry linking until the attempt cap. Preserve a conflict for repair. |
| `terminal` | Check expiry, rejection or failed edits. Verify the source and destination before planning a repair. |

In the thread list, match reservations to receipts by both thread IDs, direction and source.
An `unknown` send can still be active. A new bridge process may retry immediately.
After failed cleanup, the same process waits more than five minutes before reusing a reservation.
With a matching receipt, the bridge can finish linking without resending.

**Warning.** Replaying an uncertain send can create duplicates. Never edit mapping tables manually. The tool cannot approve or perform repairs.

1. Preserve the queue IDs.
2. Compare platform messages with saved links.
3. Escalate unresolved differences for an approved repair. See [delivery scope and retention](design/relay-catch-up.md#channel-delivery).

### History import results

Use the admin channel and bridge database to investigate incomplete imports. There is no history status command.

Each apply pass closes up to 100 failed thread imports per link when all four conditions hold.

- The job has a Fluxer thread ID and failed there with `Unknown Channel`.
- Discord’s latest saved channel list omits the thread. Without a list, the importer waits.
- Discord returned complete public and private archived thread lists for the parent channel. If the parent is unknown, any incomplete list blocks closure.
- Server sync no longer maps the thread.

The importer marks the job `done` with `closed: the thread no longer exists`. It stops counting and retrying that failure.
Server sync can reset the job when restoring a copy. Other failures retry as usual.

#### Skipped messages

Migration 00023 keeps up to 100 recent skips per job. The bridge cannot recover earlier lost reasons.
Reversing a run of skips removes those records. Server sync clears skips in the same transaction when it resets a job.

1. On the bridge database, read the latest 20 skips.
```sql
SELECT j."guildLinkId", s."jobId", s."discordMessageId", s."skippedAt", s.reason
FROM addon_history_skips s JOIN addon_history_jobs j ON j.id = s."jobId"
ORDER BY s."skippedAt" DESC LIMIT 20;
```

#### Completion notices

The bridge sends one completion notice per result to the admin channel. A change in the copied, skipped, failed or closed count creates a distinct result.

**Warning.** Notices can repeat once after upgrade because older versions kept no delivery record. A crash or database failure between Discord acceptance and saving the result can also cause repeats. The importer retries later and warns once per link and result per process.

### Unconfirmed history delivery

After a timeout or server error, check for a copy before retrying. For older records, see [migration 00020](upgrade-checks.md#database-changes).

The importer checks the last 100 destination messages. It uses an unclaimed message from the same webhook with matching text. If it knows when the attempt began, it ignores messages more than three minutes older, even for records without a text hash. If the lookup fails, the importer waits for another pass.

1. Check the logs and destination for every failed job on the link.

**Warning.** Identical posts can match the wrong message. A late response, an oversized attachment or a message outside the last 100 can lead to a second send. `!b sync history retry` restarts **all** failed jobs on the link, including uncertain sends.

2. Only if the risk is acceptable, run this in the Discord admin channel.
   ~~~text
   !b sync history retry
   ~~~
3. Check the [completion notice](#completion-notices) and destination messages.

<a id="enhanced-fluxer-access"></a>
## Fluxer database access

Use the **installer**, a SQL script that grants the bridge limited access, for name sync, ownership or token rotation. It runs separately from startup migrations.

| Default access | What the bridge can do |
|---|---|
| Checks | Two functions check storage and server registration. |
| Names | Change any webhook message’s display name if no user owns it. |
| Threads | Give webhook-owned threads to the registered bot. |
| Search | Include older channel messages in search. |

Only registered servers allow changes. Registering again updates that server’s bot only. New channels, threads and webhooks need no registration.

**Warning.** These steps change Fluxer permissions. Use an approved maintenance window. Never give the bridge the owner login.

1. Create a [dedicated login](installation.md#name-sync) named `bananafederation_bridge` without table access, ownership or role memberships.
2. Store its password in a runtime secret.
3. Create a private directory on the Docker host. Stop if either extraction step fails.
   ~~~sh
   sql_dir=$(mktemp -d)
   ~~~
4. Extract the SQL from the exact image you will run. Replace `<new-image>` with its immutable digest or local image ID.
~~~sh
docker run --rm --network none --entrypoint cat <new-image> /app/deploy/fluxer-bridge.sql > "$sql_dir/fluxer-bridge.sql"
~~~

Alternatively, set `sql_dir` to the absolute path of `deploy/` in a clean checkout of the exact build commit.

**Warning.** Keep bot tokens out of command lines, logs and reports. Use a trusted authenticated Fluxer client. Stop if either ID is uncertain.

5. Find the Fluxer server ID in the bridge logs or with this chat command.
   ~~~text
   !b list
   ~~~
6. On a trusted host with Node 24, get the bot user ID. Substitute the API origin and protected read-only token file path.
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

| Installer argument | Purpose |
|---|---|
| `-v guild_id=111111111111111111` | Replace the example with the Fluxer server ID. |
| `-v bot_id=222222222222222222` | Replace the example with the returned user ID. |
| `-v bridge_role=<login>` | Supply this on every run if your login differs. |
| `-v message_ownership=on` | This grants both [ownership permissions](#message-ownership). |
| `-v webhook_rotation=on` | This grants [rotation access](#rotate-a-fluxer-webhook-token). |

**Warning.** Omitting either option removes that capability for **all registered servers**. Use lowercase `on` on every run to retain access. Read the [ownership warning](#message-ownership) first.

7. As Fluxer database owner, run the installer once per server. Replace IDs and connection placeholders. Insert options before `-f`.
~~~sh
psql -X -h <host> -U <fluxer-owner> -d <fluxer-db> -v ON_ERROR_STOP=1 -v guild_id=111111111111111111 -v bot_id=222222222222222222 -f "$sql_dir/fluxer-bridge.sql"
~~~

If only Compose can reach PostgreSQL, use this command instead. Insert options before the input redirection.

~~~sh
docker compose -p <fluxer-project> -f <fluxer-compose-file> exec -T <postgres-service> psql -X -U <owner> -d <database> -v ON_ERROR_STOP=1 -v bridge_role=<login> -v guild_id=<server-id> -v bot_id=<bot-id> < "$sql_dir/fluxer-bridge.sql"
~~~
8. After restoring Fluxer from a dump, repeat registration for every linked server before restarting the bridge.
9. Check the [name sync logs](#name-sync-storage-checks). The bridge skips unregistered servers and retries automatically.

### Name sync storage checks

Use the `[name-sync]` logs when names, thread transfers or search updates stop. A failed check pauses these changes while chat and other features continue.

Even if Fluxer’s database is down, name sync starts and retries. It checks at startup, after two minutes and every minute while blocked.
It logs each cause once until recovery, with a SQLSTATE or network code when available. Work resumes automatically.

| Log text | Operator action |
| --- | --- |
| `Fluxer installer version unknown (storage_contract missing)`, an invalid response or an older version than required | Re-run `deploy/fluxer-bridge.sql` from this release as the Fluxer owner with the correct login, server and bot. Keep the bridge login unprivileged. |
| `Fluxer's storage changed` | Check the named missing or extra column, type or primary key against the contract. Use a compatible bridge release before writing. Do not alter Fluxer's tables to bypass the check. |
| `Fluxer ownership layout mismatch` | Re-run the installer from the running image with `-v message_ownership=on`. Keep your other installer options. |
| `Fluxer database check failed` | Check availability, login settings and function permissions. Restore connectivity or the scoped grants. |
| `Fluxer storage check passed` | If a link still skips, check server registration. |
| `Skipping Fluxer guild` | Register that server and bot with the installer. Other authorized links continue. |
| `Skipping link` with an invalid server ID | Correct the link’s Fluxer server ID. |

The check compares catalog metadata and, for ownership, the installer’s declared key and field lists. It cannot tell whether the stored fields still mean the same thing. Check how Fluxer identifies records, stores JSON and groups messages for search on Fluxer upgrades.

## Message ownership

Enable this only if linked members should control copies of their Discord messages on Fluxer. It starts off because Fluxer stores no Discord author and cannot verify authorship.

**Warning.** With `-v message_ownership=on`, the bridge login can assign any eligible message posted through the bot’s webhook to any human member of the registered server.
Anyone who controls the bridge host can use its webhook tokens to post arbitrary text under a real member’s name and picture.
Protect the login even when the switch is off. Use a dedicated bot and webhook credentials.

### What members should know

Linked members receive no further confirmation. Share the [member guide](members.md#if-your-server-uses-message-ownership) with existing members before enabling transfers.

### Enable ownership

Preview eligible messages before allowing transfers. Existing message-only transfers continue until you install post transfers.

**Warning.** With two-way settings, the bot copies a linked owner’s Fluxer post changes to Discord, including renaming, archiving, locking and tagging. Members can lock Discord posts this way without Discord moderator permission.

1. Check the bot’s Fluxer roles and parent forum or media overrides. It needs Manage Threads after transfer.

**Warning.** Existing approvals can allow immediate changes. Keep global apply off until you verify backups and previews.

2. Complete [ownership setup](installation.md#message-ownership-optional) through restart with lowercase `on` and the original role, server and bot arguments.
3. Check direction, mode and the kill switch on Discord.
   ~~~text
   !b sync status
   ~~~
4. Look for `[ownership] preview eligible=` in the logs. Repeated previews count the same messages.
5. Get totals from the bridge database.
   ~~~sql
   SELECT status, count(*), sum(eligible) FROM addon_ownership_jobs GROUP BY status;
   ~~~
6. Verify a [restorable backup](#coordinated-backup-and-restore) of both databases including transfer records.
7. Check every enabled feature and previously approved server.
8. After approval, set `BF_ADDONS_ALLOW_APPLY=true`.
9. Recreate the bridge.
   ~~~sh
   docker compose up -d bananafederation
   ~~~
10. [Allow changes on the approved server](commands.md#server-sync).
11. Compare the `given`, `already` and `refused` counts.

| What to check | What happens |
|---|---|
| Message refusals | The bridge never retries refused messages. |
| Thread refusals | Fluxer gives no reason. The bridge retries linked threads twice, at least ten minutes apart. |
| Bot ownership fails | Post retries wait. Message transfers continue. |
| Original poster (OP) | The bridge checks old and recent bot-owned posts whose first message belongs to the linked member. Unlinked posts stay with the bot. |
| OP missing | Only forum and media posts show OP. Database changes send no live notification. |
| Stale owner | Wait for a thread settings change or restart the Fluxer gateway before reloading clients. Reload alone may show stale data. |
| Appearance | After reload, messages show the member’s Fluxer name and picture. The profile card and menu still show the bridge. |
| Webhook | Search lists it until Fluxer rebuilds the index. It retains edit and delete rights. |
| Pause | Run `!b sync kill on` or disable `BF_ADDON_MESSAGE_OWNERSHIP` and recreate the service. Active batches can finish even after unlinking. |
| Opt-out or unlink | Future transfers stop. Completed transfers stay with the original account even after relinking. |
| Delays | New messages wait at least ten minutes. Absent members wait 24 hours for another check. |
| Skipped batches | Mode changes and lock timeouts skip a batch without counting a failure. |
| Database limits | The bridge allows 10 seconds to connect, 15 per statement and 17 for a response. |
| Locks | Each lock waits up to three seconds. Previews never lock rows. |

### Upgrade or roll back post ownership

Use this order to add post transfers or return to message-only ownership. Stop on any error.

| Shell setting | Value |
|---|---|
| `PGHOST`, `PGUSER`, `PGDATABASE` | Export the Fluxer host, database owner and database for psql. |
| `NEW_IMAGE`, `PREVIOUS_IMAGE` | Use verified local image references. |
| `GUILD_ID`, `BOT_ID` | Use the registered Fluxer server and bot IDs. |

**Warning.** Deploy the target bridge image first. The previous image rejects the extended channel layout and pauses message transfers if you install the target SQL first.

1. Start the new image.
   ~~~sh
   BF_IMAGE="${NEW_IMAGE:?}" docker compose up -d bananafederation
   ~~~
2. Confirm startup and add-on migration `00022-thread-ownership` in the logs.
   ~~~sh
   docker compose logs bananafederation
   ~~~
3. Create a private directory.
   ~~~sh
   sql_dir=$(mktemp -d)
   ~~~
4. Extract the matching installer.
~~~sh
docker run --rm --network none --entrypoint cat "${NEW_IMAGE:?}" /app/deploy/fluxer-bridge.sql > "$sql_dir/new.sql"
~~~

**Warning.** Missing options revoke access across servers. Keep your installer options, including any custom `-v bridge_role=...`.

5. As Fluxer owner, install once per server.
   ~~~sh
   psql -X -v ON_ERROR_STOP=1 -v guild_id="${GUILD_ID:?}" -v bot_id="${BOT_ID:?}" -v message_ownership=on -f "$sql_dir/new.sql"
   ~~~
6. Check [storage and registration](#name-sync-storage-checks).

**Warning.** **For rollback, resolve pending webhook rotations first.** Stop the bridge before recovery. Never downgrade with pending rotations. Use the current image for [recovery](#recover-an-interrupted-rotation) with `--all --recover`. Confirm zero pending rotations in the `--all` preview.

If you never enabled message ownership, the previous image needs no installer change.

**Warning.** The older installer leaves the post transfer and rotation functions in place. Removing them withdraws both grants for all registered servers. Transferred posts keep their owners.

1. If you enabled ownership, run the block one command at a time. Keep the same role override. Stop on any error.
   ~~~sh
   sql_dir=$(mktemp -d)
   docker run --rm --network none --entrypoint cat "${PREVIOUS_IMAGE:?}" /app/deploy/fluxer-bridge.sql > "$sql_dir/previous.sql"
   docker compose stop bananafederation
   psql -X -v ON_ERROR_STOP=1 -c 'DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text,text,text[],boolean);'
   psql -X -v ON_ERROR_STOP=1 -c 'DROP FUNCTION IF EXISTS bananafederation.rotate_webhook_token(text,text,text,text,boolean);'
   # Repeat this installer command for every registered server before starting the old image.
   psql -X -v ON_ERROR_STOP=1 -v guild_id="${GUILD_ID:?}" -v bot_id="${BOT_ID:?}" -v message_ownership=on -f "$sql_dir/previous.sql"
   BF_IMAGE="${PREVIOUS_IMAGE:?}" docker compose up -d bananafederation
   ~~~
2. Match `BF_IMAGE` in your deployment configuration to the running image.
3. Check [readiness](#diagnostics).

### Disable ownership or roll back the installer

Use the switch to stop future transfers. Remove database access too if the bridge should lose permission.

**Warning.** Disabling the switch leaves the database grant in place. Dropping the functions affects every registered server.
Neither action reverses transfers. Back up the current functions, grants and server registrations before changing the installer.

1. Set `BF_ADDON_MESSAGE_OWNERSHIP=false`.
2. Recreate the bridge.
   ~~~sh
   docker compose up -d bananafederation
   ~~~
3. Allow any in-flight batch to finish.
4. [Extract the installer from the image that will run](#enhanced-fluxer-access).
5. As Fluxer owner, repeat the installer command with the original role, server and bot. Omit `message_ownership` to remove both functions. Never pass `off`.

For immediate withdrawal without reinstalling, use this alternative.

**Warning.** Both grants disappear for every registered server. Preserve the backups above.

1. As Fluxer owner, run this on Fluxer.
~~~sql
DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text, text, text[], boolean);
DROP FUNCTION bananafederation.give_messages_to_member(text, text, text[], text[], boolean);
~~~

If ownership is enabled while the function is absent, the bridge warns once per unchanged problem and skips transfers. Name, thread and search maintenance continue on a compatible layout.

### Manual reversal

This restores message ownership only. Post owners retain their rights. Check `"threadOutcome"` against the backup separately.

**Warning.** Reversal cannot restore edits, deleted messages or mirrored deletions. Stop the bridge and Fluxer. Back up both databases. Rehearse on an isolated restore.

1. In a private directory, use psql on the bridge database to export the selected server link. Replace the example UUID.
~~~sql
\copy (SELECT "fluxerMessageId","fluxerUserId" FROM addon_ownership_copies WHERE outcome='given' AND "guildLinkId"='00000000-0000-0000-0000-000000000000') TO 'ownership.csv' CSV
~~~

**Warning.** A lost database reply can produce `already`. If the bridge crashed before recording a transfer and the member then relinked, the second account can show `refused` while the first owns the message.

2. Compare the export and all three results (`given`, `refused`, `already`) with pre-apply backups.
3. Include additional IDs only if you can prove this rollout assigned them.

**Warning.** If any count differs, run `ROLLBACK;`. Investigate missing, deleted or changed rows separately.

4. As Fluxer owner, run this transaction in psql.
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
   -- Check both affected row counts. Issue COMMIT only if all counts match.
   ~~~
5. Compare all three counts and both affected row counts.
6. On any mismatch, cancel the transaction.
   ~~~sql
   ROLLBACK;
   ~~~
7. Only if every check passes, commit instead.
   ~~~sql
   COMMIT;
   ~~~
8. Keep the transfer records so the bridge skips reversed IDs.
9. Remove the private export after verification.
10. Restart with ownership disabled.
11. Verify webhook edits, author names and the author index before reopening traffic.

## Rotate a Fluxer webhook token

Replace a leaked Fluxer token without losing control of earlier messages. Discord does not support this operation, so the tool skips it.

Each selected webhook keeps its ID and gets one replacement token.
It checks all links and history jobs, even outside the selection. It updates matching records in one transaction. Without history tables it updates links alone.

1. Confirm migration `00005-webhook-token-pending.js` has run.
2. Check Manage Webhooks access. Anyone with it can read replacement tokens.

**Warning.** Disable automatic restarts. An idle process can have no open sessions and still cache the obsolete token. A concurrent webhook edit can restore the old key even after verification. Prevent edits until maintenance ends.

3. Stop the bridge.
   ~~~sh
   docker compose stop bananafederation
   ~~~
4. Confirm it stopped.
   ~~~sh
   docker compose ps
   ~~~
5. Close other bridge database clients.

**Warning.** The tool checks sessions only once. A cached token can break delivery until restart. Protect backups and logs. Keep the bridge stopped until both databases agree. Skip the simple backup restart step.

6. Take a [coordinated backup](#coordinated-backup-for-archive-and-fluxer-features).
7. As Fluxer owner, run the [current installer](#enhanced-fluxer-access) with `-v webhook_rotation=on` before `-f`. Keep your other installer options.

### Preview and rotate

Choose exactly one selector. Use the same selection for preview and application.

| Selector | Scope |
| --- | --- |
| `--webhook <id>` | This selects one webhook in either store, including an import-only webhook. |
| `--link <uuid>` | This selects the channel link’s webhook. |
| `--fluxer-channel <id>` | This selects link webhooks matching `channel_links."fluxerChannelId"` and import webhooks matching `addon_history_jobs."fluxerId"`. Archive thread IDs do not select the parent job. |
| `--all` | This selects every distinct webhook ID. |

The current history target can differ from the channel where the import webhook began. Use `--webhook` or `--all` for exact ID selection.

**Warning.** Never use the Fluxer owner login for this tool. HTTP checks put credentials in paths. Disable database parameter logging, tracing and URL logging on the API and proxy. Use HTTPS to avoid `https_required`.

1. Supply the normal `BF_DB_*` settings and the dedicated **bridge login** in `BF_FLUXER_DB_*`.
2. Set `BF_FLUXER_API_URL` or use `BF_FLUXER_BASE_URL` with its derived `/api` path.
3. Preview the selection. Replace the example ID.
   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --webhook 333333333333333333
   ~~~
4. Check the summary before individual results.

| Field | Meaning |
|---|---|
| `webhooks` | Distinct selected IDs |
| `history` | IDs that history uses |
| `links` | Channel links |
| `sharedLinks` | Links sharing an ID with another link |
| `invalid` | Malformed credentials |
| `pending` | Unfinished rotations |
| `conflicts` | Disagreements between references |

5. Investigate invalid credentials separately.
6. Reconcile conflicting tokens and server references privately.
7. [Recover pending writes](#recover-an-interrupted-rotation) before applying.
8. Apply with HTTP verification. Use `--check-api` only with `--apply`.
   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --webhook 333333333333333333 --apply --check-api
   ~~~
9. Check [each result](#rotation-results). For `BF011` at any point, follow the [duplicate procedure](#duplicate-webhooks) immediately.
10. [Finish the rotation](#recover-an-interrupted-rotation) at step 2 after success, or step 1 after interruption. Confirm zero pending rotations, remove access and restart.

### Recover an interrupted rotation

Choose where to start and stop.

| Situation | Steps |
|---|---|
| Interrupted or `uncertain` rotation | 1–6 |
| Successful rotation | 2–6 |
| Preparing to rotate or roll back | 1–4, then return to your procedure |

Recovery opens a new connection to check pending IDs in `fluxer_webhook_rotations`. It saves a replacement if Fluxer accepts it and discards it if the old token still works. Unresolved pairs stay pending.

Rotation locks the webhook from the first replacement write until Fluxer commits. Recovery holds the same lock during checks and cleanup. If the lock times out after three seconds (`55P03`), the pending row remains and the outcome is uncertain.

**Warning.** Recovery writes immediately. Keep the bridge stopped. Never drop the rotation table while recovery is outstanding.

1. Recover only pending IDs.
   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --all --recover
   ~~~
2. Preview all webhooks.
   ~~~sh
   docker compose run --rm --no-deps bananafederation node dist/tools/rotateFluxerWebhook.js --all
   ~~~
3. Confirm zero pending rotations.
4. Investigate each refusal and resolve all failures.
5. As Fluxer owner, rerun the installer without `webhook_rotation`. Keep other options.
6. Unless rolling back, start the bridge to load current credentials.
~~~sh
docker compose start bananafederation
~~~

### Rotation results

Check each webhook before retrying. Read the reason alongside the outcome.

| Field | Meaning |
|---|---|
| `webhook` | This identifies the webhook. |
| `storage` | `link`, `history` or `both` identifies the source. `pending` means only the unfinished rotation remains. |
| `links`, `jobs` | These count references. |
| `link`, `channel` | These identify a representative link and channel. |
| `outcome` | This reports the result for this webhook. |

Failures include a fixed reason or SQLSTATE. A failed capability check provides an `action`.

| Exit code | Meaning |
| --- | --- |
| 0 | The operation succeeded. An empty `--all` selection also succeeds. |
| 1 | Setup, connection or session check failed before processing. |
| 2 | An explicit selector matched zero eligible webhooks, or a webhook was refused, failed a check or has an uncertain result. Check the summary and selector first. |

The tool saves the replacement as pending (**staging**), then makes it live in both databases (**promotion**).
With `--check-api`, success requires matching rejection statuses for old and random tokens and HTTP 200 with the same ID for the replacement.

| Outcome | Meaning and action |
| --- | --- |
| `would_rotate` | The stored token matched. Preview changed nothing. |
| `rotated` | Both databases have the replacement. |
| `refused` | Check selector, format, pending state and installer grants against the reason below. |
| `cleared` | The old token remains. Resolve any reported failure before retrying. |
| `uncertain` | Check connectivity and run recovery. A failure before staging needs no reversal. |
| `unconfirmed` | The bridge promoted the token but the final probe failed. Repeat the preview before starting. |
| `old_key_returned` | The last probe found multiple keys. Follow the duplicate procedure below. |
| `api_failed` | HTTP failure leaves the write intact. Check API routing, rate limits and credential status. |

A failure after promotion does not undo the write.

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
| `BF010` | The webhook is missing, the token differs or an ownership or storage check failed. | Verify registration, bot, channel, webhook ownership and stored credential. |
| `BF011` | The webhook is ambiguous or keys collide. | Follow the duplicate procedure below. |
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

### Duplicate webhooks

Use this procedure for `BF011` at any step or `old_key_returned`.

**Warning.** Multiple rows can leave the old token usable. Keep the bridge stopped. Never print row keys or tokens. Restore a consistent backup if the intended row is unclear.

1. Stop Fluxer writes.
2. Have the Fluxer owner back up both databases.
3. Have the owner reconcile duplicate webhook rows privately.
4. Retain only the validated replacement matching the bridge’s pending or promoted credential.
5. Resume Fluxer.
6. [Recover pending links and repeat the preview](#recover-an-interrupted-rotation).
7. Verify revocation before reopening access.

## Offline history repair

[Repair imported dates, threads or search coverage](offline-history-repair.md).

### Prepare thread files

[Copy attachments first](offline-history-repair.md#prepare-thread-files).

### Thread move results

[Check moved and skipped IDs](offline-history-repair.md#thread-move-results).

### THREAD_MOVE_UNCERTAIN

[Check both databases](offline-history-repair.md#thread_move_uncertain) before retrying.

### Reverse a thread move

[Reverse only a confirmed bridge-only move](offline-history-repair.md#reverse-a-thread-move).

## Archive

[Choose an archive check](archive-operations.md).

### Historical archive reconciliation

[Compare older messages with Discord](archive-operations.md#historical-archive-reconciliation).

### Archive integrity check

[Verify restored files without changing them](archive-operations.md#archive-integrity-check).

#### Writer requirements

[Use one trusted writer](archive-operations.md#writer-requirements).

## Dashboard link operations

Use the [dashboard](dashboard.md#who-can-do-what) to check permissions or clean up a failed link. For chat-based administration, see [commands](commands.md).

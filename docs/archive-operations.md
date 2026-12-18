# Archive operations

[Update copies from Discord](#historical-archive-reconciliation) or [inspect a restore](#archive-integrity-check) without changing it.

## Historical archive reconciliation

If edits or deletes went missing, check [writer requirements](#writer-requirements) first.

1. Verify the volume, single archive process, server link, Discord channel list, exclusions and access to history and message content.

**Warning.** Even read-only and dry-run checks can delete local messages and unshared files. Rehearse in isolation. Keep a coordinated backup. For inspection alone, use [integrity checks](#archive-integrity-check).

2. Set `BF_ARCHIVE_RECONCILE_CHANNELS` to up to 50 exact Discord channel or thread IDs separated by spaces or commas. A parent does not select its threads. Wildcards do not work.
3. Recreate the bridge.

~~~sh
docker compose up -d bananafederation
~~~

4. Check archive logs for completed checks, confirmed removals and delays.
5. Check each selected ID against the saved Discord list and the bridge database. Expect `current` for each ID. An ID can stay at another status if it is excluded, forbidden, failed or missing from Discord.
   ~~~sql
   SELECT "channelId", status FROM addon_archive_channels
   WHERE "channelId" IN ('111111111111111111', '222222222222222222');
   ~~~
6. Compare with an independent inventory. Reaching the saved upper ID cannot reveal events Discord omitted.
7. Check for file problems.
8. To stop the checks, clear `BF_ARCHIVE_RECONCILE_CHANNELS`.
9. Recreate the bridge. It retains progress and earlier changes.

~~~sh
docker compose up -d bananafederation
~~~

| Topic | What happens |
|---|---|
| Eligible threads | Archived threads with known parents qualify even without recent messages. |
| Gaps | Channel, parent and category exclusions override selection. Permissions and per-parent limits can omit threads. |
| Scale | The bridge reads progress in groups of 2,000. It rejects over 100,000 targets per server. |
| Scope | Only local copies change. Checks never post, reopen threads, edit Discord or change Fluxer messages. |
| Cleanup | The bridge saves progress and file references together before removing files. |
| Startup | With add-ons enabled, migration 00019 locks the archive channel table to add four progress fields, even with no channels selected. |
| Deletion | Only Discord’s direct 404 Unknown Message proves deletion. Short or empty pages, generic 404s, inaccessible channels and malformed responses do not. |
| Conflicts | Conflicting records stop the pass. Opt-outs and earlier redactions take priority. |
| Empty message | If text and attachments disappear without a new edit, the bridge stops to protect the saved copy. |
| Coverage | After regular work, each pass checks up to 100 IDs in numeric order through the last regular scan’s saved ID. Busy archives may wait. |
| Missing messages | The bridge checks up to five individually per pass. |
| Timing | Client, database or disk waits can exceed the 20-second request budget. |
| Retry | Temporary failures delay checks 1, 2, 4 and 8 minutes. After five failures, other errors or completion, checks wait at least 24 hours. |
| Files | Missing references retry separately. HTTP 403 or 404 triggers a fresh URL request. Retries stop after five failures. |
| Limits | Checks cannot recover unavailable files or detect all damage. Live updates and regular scans run independently. |

Use [coordinated recovery](operations.md#coordinated-backup-and-restore) for earlier data. Reapply deletions and opt-outs before showing it.

## Archive integrity check

Check restored data before reopening. The tool starts no bot and cannot migrate, delete or repair data.

**Warning.** Stop all writers before capture. Concurrent changes invalidate counts. Preserve the original backup. Use an isolated, immutable database restore and matching archive volume. Inspection can read every private message and file.

Use a clean environment without bot tokens. Set read-only `BF_DB_HOST`, `BF_DB_NAME`, `BF_DB_USER` and `BF_DB_PASS_FILE`. Set `BF_DB_PORT` unless using 5432.

1. Mount the archive read-only at an absolute path without symbolic links.
2. Set `BF_ARCHIVE_DIR` to the directory containing `files/`.
3. Run the matching build’s full check.

~~~sh
node dist/tools/archiveVerify.js
~~~

A two-digit lowercase hexadecimal prefix limits disk scanning and distinct file totals only. All message and file rows still count. One prefix cannot verify a full restore.

~~~sh
node dist/tools/archiveVerify.js --prefix ab
~~~

4. Save the JSON report and exit status.
5. Compare message, reference and distinct file counts with the independent inventory and recovery point. Two empty stores can agree.

| Exit | Meaning |
| --- | --- |
| 0 | All checks passed within the requested scope. |
| 1 | The tool could not finish. Check settings, schema, access, timeouts and snapshot stability. |
| 2 | Inspection completed with findings. Pending, failed or unavailable files also produce this result. |

| Check | What it covers |
|---|---|
| Database | The tool counts incomplete files, invalid metadata, opt-out conflicts, missing references, stale attachments and conflicting attachment sizes. |
| Disk | The tool compares sizes and SHA-256 digests with regular files under `files/ab/<digest>`. Several records can share one file. Shared stickers can outlive the original message. |
| Limits | The tool waits 30 seconds per statement and 5 seconds per lock. It checks the 24-hour scan deadline between operations. |
| Files | The tool allows 10 minutes and 1 GiB per file and one million entries per directory. Blocked filesystem calls can exceed deadlines. |

Check failed channels and retry queues separately. The inspection cannot find Discord messages or events missing from both copies. It does not check backup retention, saved member details, temporary files or objects stored in Fluxer.

**Warning.** Never delete a file solely because of a report. Keep personal data isolated until deletions and opt-outs are current.

1. Investigate every discrepancy, including unexpected entries, unsafe sizes and unreferenced files, before release.

## Writer requirements

Allow one trusted writer. Protect the private volume and parent directories against concurrent changes.

The writer rejects redirected directories. Each process serializes operations per file hash and queues page reads, edits and deletes per channel.

Each page or edit saves message and file records together. Downloads may finish later. Cleanup follows commit. Crashes can leave unreferenced files. Malformed pages halt progress.

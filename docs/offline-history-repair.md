# Offline history repair

Use [history repair](design/history-rewrite.md) to restore Discord dates or thread IDs with the matching bridge build.

**Warning.** This tool supports ID moves only on Fluxer `fluxer-release@2026.1130.3209`. Check the deployed release before every run. Repair before upgrading Fluxer. On newer releases, never run `--apply` or `--threads --apply` to move IDs. Wait for explicit support.

Later releases keep extra records under old IDs. Thread polls can lose votes and never close. Deleted messages can still trigger reply notifications. Reaction limits can fail. Saved links and favourites’ source links can break. Reply indexes, counts and queued mentions can retain old IDs.
Even the supported release has [known exceptions](design/history-rewrite.md#not-moved).
After an accidental move, [restore both databases](operations.md#coordinated-backup-and-restore) from the pre-run backup.

1. In the exact source checkout used for deployment, check the tag. Expect the exact release above. Stop if uncertain.
   ~~~sh
   git -C <fluxer-source> describe --tags --exact-match
   ~~~

**Warning.** Both databases commit separately. Stop both services and block other writers throughout repair. Session checks only detect current connections. Never overwrite later activity. Stop for uncertain layouts, references or recovery evidence.

2. Rehearse [coordinated restoration](operations.md#coordinated-backup-and-restore) in isolation.
3. Compare migration markers and triggers on Fluxer and its restore. Expect identical results, including `messages_partition_key_v1`, `sort_id_v1` and `fluxer_kv_sort_id_fill`.
   ~~~sql
   SELECT row_key FROM public.fluxer_kv
   WHERE table_name='__fluxer_schema_migrations' ORDER BY row_key;
   SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger
   WHERE tgrelid='public.fluxer_kv'::regclass AND NOT tgisinternal ORDER BY tgname;
   ~~~
4. Supply [both database connections](configuration.md#file-settings-and-modes) in an isolated shell.
5. Set `BF_FLUXER_APP_ID` to the bot user ID.
6. Preview the repair.
   ~~~sh
   node dist/tools/historyRewrite.js
   ~~~
7. Check `skipped`. The tool skips copies whose webhook differs from the link’s (`webhook does not match`). Stop on `Rebuilt key does not match`.
8. Compare counts, links, permissions, webhook owners and file hashes with the inventory. Preserve private file lists and delivery IDs.
9. On the isolated copy, test API reads, attachments, replies, pins, search, edits and deletion rights. Expect the same results as on production. Then plan the production downtime, backup and rollback.

Unknown flags, hidden storage, changed columns or primary keys stop the tool.
If known newer tables contain records, previews and file listings warn on standard error. Both ID moves exit 1 before writing and name the tables.
Empty tables and future names escape detection. Always check the release first.
`--buckets --apply` changes search coverage without moving IDs and bypasses only this newer-record check.

## Apply the repair

**Warning.** Give Fluxer owner credentials only to the offline process for `--apply`. Check skipped threads even after partial success.

1. Move the channel messages. The tool skips a copy if its ID or channel changed since the preview.

~~~sh
node dist/tools/historyRewrite.js --apply
~~~

2. To include earlier messages, lower the search starting point before rebuilding search. This invalidates only that server’s search entries.

~~~sh
node dist/tools/historyRewrite.js --buckets --apply
~~~

## Prepare thread files

Each thread needs an active link that server sync created and a matching parent, server and webhook. A move also updates replies and references.

**Warning.** Keep the API isolated from writes. Copy attachments first or thread links will break.

1. Preview thread moves.

~~~sh
node dist/tools/historyRewrite.js --threads
~~~

**Warning.** A failed listing can leave a partial manifest. Stop on any nonzero exit.

2. Save the private list of files to copy.

~~~sh
node dist/tools/historyRewrite.js --thread-files > moves.jsonl
~~~

3. Copy `deploy/copy-thread-files.mjs` from the matching checkout into Fluxer's API container. The bridge image omits it.
4. Supply the protected manifest there.
5. Copy the files inside that container.

~~~sh
node copy-thread-files.mjs < moves.jsonl
~~~

6. Verify the copied objects against the manifest.
7. Stop the API container.
8. After verification, move the threads.

~~~sh
node dist/tools/historyRewrite.js --threads --apply
~~~

## Thread move results

Only `--threads --apply` prints `OLD_THREAD_IDS` followed by the former IDs of moved threads to standard error. Save this line with the inventory.

| Result | Meaning |
|---|---|
| `movable` and `moved` | Both previews and real runs count valid plans. Only completed moves count as moved. |
| Member settings | A conflict in a member’s channel settings blocks that thread. Otherwise the settings follow the thread. |
| Skipped IDs | Both modes log IDs and count reasons. The tool continues after thread data errors. Any failed thread causes exit 1 after the summary. |
| `stopped` is true | Connection loss, timeout or authentication failure stops the run immediately with exit 1. |
| Interrupted commit | The tool checks the affected database once on a fresh connection. A confirmed Fluxer change counts as moved. The tool reverses the bridge change only if Fluxer rolled back. |
| `THREAD_REVERSAL_FAILED` | The tool increments `reversalFailures`. [Check both databases](#thread_move_uncertain) before retrying. |

## THREAD_MOVE_UNCERTAIN

`THREAD_MOVE_UNCERTAIN old=<id> new=<id>` means the connection failed during commit and one fresh read could not establish the result. The tool leaves the records alone, increments `uncertain`, stops and exits 1. Use the same checks after `THREAD_REVERSAL_FAILED`. The database may have completed the reversal even if its reply never arrived.

**Warning.** Keep both services stopped and prevent all other processes from writing. Wait for the failed sessions to finish. Never reverse a move based on a log line alone.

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

5. Require exactly one row from each query.
6. Compare messages with the pre-run inventory. Use the table only if IDs agree with each side’s mapping.

| Fluxer | Bridge | Action |
| --- | --- | --- |
| New | New | Both databases moved. No repair is necessary. |
| Old | Old | Neither side needs repair. Preview again after restoring connectivity. |
| Old | New | [Reverse the bridge record](#reverse-a-thread-move). |
| New | Old | Preserve Fluxer’s committed move. Recover the matching bridge state from a verified post-move copy or use [coordinated recovery](operations.md#coordinated-backup-and-restore). |

For missing, duplicate, unreadable or inconsistent results, keep writers stopped. Resolve access problems and repeat the checks. Use coordinated recovery if the mismatch remains.

## Reverse a thread move

Use this only if [both checks](#thread_move_uncertain) confirm Fluxer kept the old ID and the bridge has the new ID. It changes only the bridge.

**Warning.** Capture a recovery point first. Use read-only pre-run copies in a separate `pre_move` schema. Never substitute live tables. Roll back immediately if any count differs.

1. Identify affected primary keys and expected counts from the pre-run copy.
2. Verify `old`, `new` and `link`.
3. Start one transaction on the bridge database.
   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '5s';
   SET LOCAL statement_timeout = '5min';
   ```

4. Restore the mapping and related thread IDs by primary key. Require exactly one mapping.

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

5. Restore message IDs and metadata from the same backup. Leave invalidated Fluxer snapshots cleared.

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

6. Compare all returned IDs and counts with the inventory.
7. Cancel on any mismatch.

~~~sql
ROLLBACK;
~~~

8. Only if every check passes, commit instead.

~~~sql
COMMIT;
~~~

9. Repeat both read-only checks.
10. Preview again before retrying.

~~~sh
node dist/tools/historyRewrite.js --threads
~~~

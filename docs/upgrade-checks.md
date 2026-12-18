# Before a risky upgrade

[Start the upgrade](operations.md#upgrade-to-a-new-image) here only when release notes flag a risk.

## On the rehearsal copy

Use isolated storage and the pinned image or [build from checked source](../CONTRIBUTING.md#verification).

**Warning.** [Isolate the copy](operations.md#write-boundaries). Use disposable accounts and private servers. Omit secrets from reports. Stop for unexpected access, missing files or delivery records, duplicates, repeated reconnects or migration errors. Resolve problems first.

1. Record the revision, image digest, configuration locations, database and schema versions, volume names, owners and sizes.
2. Preserve the old image, files, SQL, grants, webhook IDs and outstanding work.
3. Schedule downtime if you cannot capture a consistent backup.
4. Verify a [restore](operations.md#coordinated-backup-and-restore) before deployment.
5. Check [`BF_RELAY_CATCH_UP_MAX_AGE_HOURS`](configuration.md#postgresql-and-relay) against expected downtime.
6. Verify UID/GID 1000 access to `/config` and archive volumes. Change ownership only with approval.
7. Check disk space, connections and PostgreSQL access.
8. Run the [queue check](operations.md#queue-inspection) before migration.
9. Resolve duplicates and investigate earlier sends and [unfinished imports](operations.md#unconfirmed-history-delivery).
10. Keep name sync off until [access tests](operations.md#enhanced-fluxer-access) confirm allowed and denied operations.

**Warning.** Stop on timeout. For 00004, follow [index recovery](operations.md#message-link-index).

11. Time the [migrations](#database-changes) on restored data.
12. Confirm a second startup runs no migrations.
13. Test both bots with messages, replies, files, edits, deletes, reconnects and a permission denial.
14. Check dashboard login and private monitoring.
15. For [thread recovery](design/relay-catch-up.md#thread-and-forum-recovery), expect `[catch-up] Threads done` without `[catch-up] Thread recovery incomplete`.

## On production

Switch only after rehearsal passes.

1. Stop the old bridge.
2. Block replicas and scheduled tools.
3. Resume the [upgrade](operations.md#upgrade-to-a-new-image) at step 5.
4. Enable approved features individually.

## Database changes

On the copy, allow 10 seconds per connection or lock and 60 per statement.

A reservation records an intended send. A receipt stores its destination ID. A checkpoint marks where scanning resumes.

| Migration | Effect |
|---|---|
| Base 00003 | Stores pending sends, receipts, retry times and checkpoints. Each source must be unique per direction. |
| Base 00005 | Stores replacement webhook tokens until confirmation. |
| Add-ons 00017 and 00018 | Track role removals after unlinking and resume missed thread messages. |
| Add-ons 00019 and 00020 | Track archive checks and history delivery attempts. |
| Add-ons 00021 and 00022 | Track message and post ownership even with transfers off. |
| Add-on 00023 | Records skips and announced import results. |

**Warning.** Add-on migrations can fail while chat continues. Keep older versions stopped. Investigate before restarting or use [coordinated recovery](operations.md#coordinated-backup-and-restore).

For 00020, rehearse the lock wait and [validation scan](https://www.postgresql.org/docs/16/sql-altertable.html) on restored data.
The migration adds optional attempt and outcome fields using the existing delivery index. It cannot reconstruct earlier sends.
The exclusive lock ends before validation. The constraint protects new writes once the columns commit.
Keep the constraint comment so startup recognizes the change and resumes validation. An unrelated column with the same name stops migration.

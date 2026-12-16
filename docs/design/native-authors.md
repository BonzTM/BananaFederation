# Transferring ownership of imported posts

**Disabled.** This is a proposed capability. There is no transfer command, endpoint, maintenance grant or automatic claim on account linkage. Do not change author IDs in the database.

## Required authority

An imported post can carry an original author's display name without giving that person control of the copy. A real transfer could grant editing and deletion rights, change search results and exports, affect notifications and moderation, or break synchronization. Channel or forum ownership is a separate decision.

Before considering a transfer, require all of the following.

1. Prove the original author, the verified association between the two accounts, the exact destination copy and the installation that created it. Reject native posts, mismatched webhooks, uncertain provenance and unverified accounts.
2. Show the recipient the exact posts, current and proposed owner, rights, risks and rollback limits. Collect fresh, explicit, revocable consent for that scope.
3. Require separate owner approval of the same manifest, rights preview and plan digest. A standing grant or previous approval of timestamp repair is insufficient.

Decline on missing, expired, revoked, changed or reused evidence. Never infer consent from a link, import, reaction or past participation. Never reassign posts automatically on account changes or unlinking.

## Proposed service boundary

Use a supported platform operation where possible. For self-hosted Fluxer, isolate any privileged operation in a separate handler under the installation owner's control. Keep storage credentials there. The caller can request a named preview or an approved plan. It cannot submit SQL, arbitrary row updates or a replacement identity of its choice.

Verify the pinned platform build, permissions, source proof, target state, approvals and lease under lock. Keep an idempotency key and a receipt for each decision. Record identifiers and digests only where needed for audit. Stop on conflicting changes or unknown results. Fence writers and reconcile the receipt trail before resuming. Keep the [existing SQL grants](../../deploy/fluxer-bridge.sql) limited to their current purposes.

## Acceptance tests before implementation can be enabled

- Exercise unrelated authors, false linkage, revoked or stale consent, reused approvals, changed content, deleted accounts and a conflicting moderator action.
- Test who can edit, delete, export, search, moderate and receive notifications. Verify that a member action cannot propagate an unintended deletion back to another system.
- Recheck replies, mentions, files, reactions, client caches, search and thread ownership on isolated copies. Verify delivery deduplication after authorship changes.
- Rehearse interruption and rollback with an independently verified recovery point. Preserve subsequent activity and deletion choices. Block release on any unexplained gap.

See [history repair](history-rewrite.md), [data handling](../privacy.md) and [recovery](../operations.md#coordinated-backup-and-restore).

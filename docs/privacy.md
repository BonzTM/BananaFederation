# Data handling for self-hosted installations

Operators must tell members who can read each destination, how long data stays and how to make a private request. The software provides no shared hosting or support service.

| Feature | What stays on file | What the operator should do |
|---|---|---|
| Live chat | The other server receives messages, media and author names. The bridge records which messages belong together. | Check who can see each destination. After downtime, compare both sides for missing edits and deletions. |
| Retries | The database holds messages awaiting delivery. It may keep the destination message ID after removing the text. | Check [retention](design/relay-catch-up.md#channel-delivery) before promising deletion. |
| Dashboard | A cookie lasts up to 30 days. The database stores login details, IDs, names, avatars, servers and permissions. | Use HTTPS and a unique signing key. Signing out ends the session but leaves messages and linked accounts intact. |
| Account linking | The bridge saves linked accounts, confirmation requests, roles and moderation records. | Check for roles still awaiting removal after unlinking. |
| Message ownership | The database tracks transfers in `addon_ownership_jobs` and `addon_ownership_copies`. | Tell members that past and future messages can appear under their Fluxer names. Unlinking leaves completed transfers intact. |
| Name sync | The archive keeps Discord profile details. The bridge updates display names in Fluxer. | Register only approved servers with the [installer](operations.md#enhanced-fluxer-access). |
| Webhook rotation | The database holds replacement credentials in `fluxer_webhook_rotations` until the change finishes. | Protect database access, logs and backups like passwords. |
| Archive | The bridge saves Discord messages, member details and file references in PostgreSQL. Messages can share files on disk. | Get community approval before enabling storage. Restrict access to both locations. The archive runs even during previews. |
| Logs and backups | Logs can identify people. Backups can contain all these records. | Restrict access, check logs before sharing, encrypt backups and test recovery in isolation. |

## Opt-out and deletion

With account linking and history import enabled, [member DM commands](members.md#dm-commands) support edits, deletion and opt-out. After `history-optout`, future imports omit name, avatar and text. Future ownership transfers skip that person. The archive hides the text and removes links to the files. Metadata, shared files, earlier copies, logs and backups can remain. Live relay continues.

1. Accept requests privately.
2. Verify the requester's identity.
3. Check both platforms, stored copies, failed jobs, file references and backups.
4. Use the [bot commands](members.md#dm-commands) or the platform’s deletion controls.
5. Send unresolved message IDs and the action still needed privately to the administrator of the affected service.
6. Record unresolved items without copying message text into a ticket.

[Historical review](operations.md#historical-archive-reconciliation) can detect missed changes in selected channels. Keep deletion and opt-out records available during restoration. Reapply them before allowing anyone to read restored content. Set a retention policy for archives and backups.

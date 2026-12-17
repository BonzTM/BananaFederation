# Data handling for self-hosted installations

The community operator chooses which routes and features to enable. Document the destination platforms, access rules, retention decisions and a private contact for data requests before connecting real users. This repository supplies software. It does not operate a shared chat or support service.

| Area | Stored or transferred information | Operator responsibility |
| --- | --- | --- |
| [Live relay](../src/modules/relay/messageRelay) | Copies of chat content and media, author labels, links between platforms and delivery evidence | Explain who can read each destination. Verify permissions before linking. Review gaps after missed events. |
| [Queue](../src/modules/relay/MessageQueueService.ts) | Retry payloads, identifiers, outstanding reservations and receipts | The default retry window is five minutes. Failed records eligible for cleanup use the longer of the configured TTL and seven days. The queue retains payloads for automatic retries after an ambiguous send. A saved receipt allows linking without resending. |
| [Dashboard](../src/modules/web/session.ts) | A session cookie and server-side account IDs, names, avatars, guilds, permissions and authorization state | Restrict access. Use HTTPS and unique session secrets. Cookie maximum age is 30 days. Logging out ends a session. It does not erase relay copies or identity mappings. |
| [Identity](../src/modules/identity/flow.ts) | Verified account associations, challenge state, role and moderation synchronization data | Explain the consequences of linking and unlinking. Review pending cleanup. An association does not transfer post ownership. |
| [Archive](../src/modules/archive) | Discord messages, metadata, member records, file references and deduplicated bytes on disk | Limit access to both the database and file volume. The archive can store data outside apply mode. Keep the feature off until the community approves its scope. |
| Logs and backups | Operational events, identifiers and copies of the data above | Restrict access. Review logs for sensitive details before sharing. Encrypt backups and test restoration in isolation. |

## Opt-out and deletion

When identity commands are enabled, send `history-optout` to the bot by direct message. See the [command implementation](../src/modules/identity/flow.ts). This affects imported history and archive handling. Do not assume every existing destination post, backup or log changed. Redaction can retain metadata and files still referenced by other messages.

For a deletion or access request, contact the operator privately. Verify the requester's identity. Check both platforms, stored copies, failed jobs, file references and backups. Use supported application controls. Escalate incomplete or unsupported cases. Keep a record of unresolved items without copying message text into a ticket.

[Historical review](operations.md#historical-archive-reconciliation) can detect missed changes in selected channels. Keep deletion and opt-out records available during restoration. Reapply them before allowing anyone to read restored content. Archive and backup retention periods require a separate policy review. This release sets no new purge schedule.

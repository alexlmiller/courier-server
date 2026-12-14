# Extension: thread notes

- Capability: `https://alexmiller.net/jmap/thread-notes`
- Version: 1
- Status: shipped

Private notes attached to an email thread, synced between the Mac and iPhone clients.

## Capability object

In the Session's `capabilities` and in each account's `accountCapabilities`:

```json
{ "maxBodyLength": 65536 }
```

## Type: ThreadNote

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `threadId` | `Id` | no | yes | Must name an existing thread on create. Stable, because threads are never merged after assignment |
| `anchorEmailIds` | `Id[]` | yes | no | Internal ids of the thread's emails when the note was created or last updated. A stable internal anchor that doesn't depend on Message-ID, which can be missing or duplicated |
| `body` | `String` | no | no | Markdown, at most `maxBodyLength` UTF-8 bytes |
| `created` | `UTCDate` | yes | yes | |
| `updated` | `UTCDate` | yes | no | |

## Methods

- `ThreadNote/get`, `ThreadNote/changes`: standard (RFC 8620 sections 5.1, 5.2)
- `ThreadNote/set`: standard (section 5.3). `SetError` `invalidProperties` if `threadId` doesn't
  exist, `body` is too long, or a create names any property other than `threadId` and `body`.
- `ThreadNote/query`, `ThreadNote/queryChanges`: filter `{ "threadId": Id }`; sort by `updated`
  and `created`, every comparator applied in order, newest update first without a `sort`.
  `anchor` and `anchorOffset` work as in RFC 8620 section 5.5. At most 1000 ids per page. Another filter key is
  `unsupportedFilter`, another sort property `unsupportedSort`.

## Server behavior

- When every email in a thread is destroyed, the note stays (orphaned, still with its
  `anchorEmailIds`) and is shown in an "orphaned notes" view. It is never silently deleted.
- Restores keep notes: they are in checkpoints and the journal (ADR-0008).
- Notes never appear in any outbound mail, export to third parties or agent interface unless that
  interface opts in explicitly.

## Push

`StateChange` events over WebSocket and EventSource include `ThreadNote` when it changes. Note
changes **never** trigger a visible APNs alert.

## Agent access

Excluded from the MCP endpoint unless the `MCP_THREAD_NOTES` var is `"true"`. The `jmap` tool refuses
`ThreadNote/*` methods otherwise, and the refusal is audited.

## Build order

Built concretely first (ADR-0005). The generic extension framework is extracted when the second
extension arrives.

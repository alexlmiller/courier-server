# Extension: audit log

- Capability: `https://alexmiller.net/jmap/audit`
- Version: 1
- Status: shipped with the MCP endpoint

A read-only record of what agents did through the MCP endpoint. Each MCP tool call by an agent
writes one `AuditEntry`, including failed and refused calls. Calls by the owner's own clients are
not entries. Their changes carry an actor internally: `owner` for the account token,
`device:<OAuth client id>` for a signed-in device, and
`agent:<OAuth client id>` for an agent.

## Capability object

`{}` in the Session's `capabilities` and in the account's `accountCapabilities`.

## Type: AuditEntry

Every property is server-set and immutable.

| Property | Type | Notes |
| --- | --- | --- |
| `id` | `Id` | |
| `at` | `UTCDate` | When the call finished |
| `actor` | `String` | `agent:<OAuth client id>` |
| `clientName` | `String` | The client's name at consent time. Self-asserted unless the client id is a Client ID Metadata Document URL |
| `tool` | `String` | MCP tool name, such as `send_email` or `jmap` |
| `methods` | `String[]` | JMAP method names the call ran, in order. `blob:<blobId>` for an attachment download |
| `changes` | `{type, id, op}[]` | Objects the call changed: `type` is a JMAP type name, `op` is `c`, `u` or `d`. At most 500 |
| `changesOmitted` | `UnsignedInt` | Changes beyond the 500 listed |
| `error` | `String\|null` | Method error types (comma-separated) or the refusal reason. `null` when every method succeeded |

## Methods

- `AuditEntry/get`: standard (RFC 8620 section 5.1), except `ids: null` returns `requestTooLarge`.
- `AuditEntry/changes`: standard (section 5.2).
- `AuditEntry/query`: filter `{ actor?: String, objectId?: Id, after?: UTCDate, before?: UTCDate }`,
  all ANDed. Another filter key is `unsupportedFilter`; a sort property other than `at` is
  `unsupportedSort`. `objectId` matches entries that changed that object. Sorted by `at`: newest first
  without a `sort`, otherwise by the first comparator's `isAscending` (default true). Default
  `limit` 100, at most 1000. `total` only with `calculateTotal`.
- `AuditEntry/queryChanges`: returns `cannotCalculateChanges`.
- There is no `/set`. Entries can't be changed or destroyed through JMAP.
- Entries are kept 365 days. The server then deletes them, and `AuditEntry/changes` reports them as
  destroyed.

## Push

`StateChange` includes `AuditEntry`. It never triggers an APNs alert.

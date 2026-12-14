# Extension: snooze

- Capability: `https://alexmiller.net/jmap/snooze`
- Version: 1
- Status: shipped

Takes a thread out of the Inbox until a time, or until a new message arrives in it. The server
does the moves and the timing, so every device agrees.

## Capability object

`{}` in the Session's `capabilities` and in the account's `accountCapabilities`.

## Type: Snooze

An object exists only while its thread is snoozed.

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `threadId` | `Id` | no | yes | Required. Must exist. One Snooze per thread (`alreadyExists`) |
| `until` | `UTCDate` | no | no | Required. Must be in the future |
| `returnOnReply` | `Boolean` | no | no | Default `true` |
| `reminder` | `Boolean` | yes | yes | `true` when none of the thread's emails was in the Inbox at create ("remind me if there is no reply") |
| `followUp` | `Boolean` | no | no | Default `false`. When `true`, marks an explicit follow-up reminder and skips recording a negative triage snooze signal |

## Methods

Standard `/get`, `/changes`, `/set` and `/query` (filter by `threadId`), as in
[settings](settings.md#methods).

## Server behavior

- **Create:** the thread's emails in the Inbox move to the `Snoozed` mailbox (role `snoozed`,
  created on first use). Other mailboxes they are in are kept.
- **Update `until`:** reschedules the return.
- **Return:** at `until`, or when a non-junk message is ingested into the thread and
  `returnOnReply` is true, the thread's emails in `Snoozed` move back to the Inbox and the Snooze
  is destroyed. Read state doesn't change.
- **Destroy:** returns the thread now, the same way.
- **Reminder** (`reminder: true`): create moves nothing. At `until` the thread's newest Email is
  added to the Inbox, keeping its other mailboxes, and alerts as a timed return does. A message
  that arrives first destroys the Snooze when `returnOnReply` is true, and the new message is the
  reminder.
- The return runs as a job, so it happens
  even when no client is connected.

## Push

`StateChange` includes `Snooze`, and the Email and Mailbox changes from each move.

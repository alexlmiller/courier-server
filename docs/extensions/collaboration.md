# Shared inbox collaboration

Include `https://alexmiller.net/jmap/collaboration` in `using` when a shared account
advertises the capability. Its `accountCapabilities` entry gives the current `memberId`
and `canPost`. Internal notes are visible to all members of the inbox and to
[agents granted note access](../run.md#shared-inbox-agents). They stay separate from
outgoing messages and [private thread notes](thread-notes.md).

## Personal mail state

Use ordinary `Email/set` updates for `$seen` and `$flagged`. To dismiss a thread, patch
each Inbox message with `{"mailboxIds/<inboxId>": null, "mailboxIds/<archiveId>": true}`.
Reverse the move to undo. These changes apply only to the signed-in member, even with
the Read role. Mixing in a shared change as a reader rejects the entire message patch.
Other keywords, moves to Trash and deletes affect everyone and require Organize.

`Email/get`, `Email/query` and `Mailbox/get` counts reflect that member’s view. Keep caches
per login and account. The login’s [JMAP WebSocket](https://www.rfc-editor.org/rfc/rfc8887)
delivers `StateChange` by mailbox ID. On a shared Email change, call `Email/changes`
and refresh collaboration for affected threads. A note advances Email state too.
Catch up on reconnect and poll when push is unavailable.

## Reading a thread

Call `Collaboration/get` with `{ accountId, ids, before? }` and up to 100 thread IDs.
The result contains `accountId`, `memberId`, active member IDs in `members`, `canPost`,
Email `state`, `notFound` and a `list` of threads.

| Thread field | Meaning |
| --- | --- |
| `id` | Thread ID |
| `unseenByAnyone` | No member has marked the latest incoming Inbox message read. Marking it unread again leaves this false. Agent reads have no effect. |
| `needsYou`, `latestMentionId` | An outstanding mention of this member and the latest such note ID, or `false` and `null` |
| `draftBy` | Creator of the newest remaining draft, or `null` |
| `replyBy` | Submitter of the latest accepted reply created since the latest incoming Inbox message, or `null` |
| `notes`, `hasOlderNotes` | Up to 20 notes in chronological order and whether earlier notes exist |

A note contains `id`, `author`, `body`, `mentions` and `at` in Unix milliseconds. Authors,
draft creators and submitters use [activity actor IDs](activity.md). To page backward,
request one thread and pass the oldest returned note ID as `before` (exclusive).

For an attention indicator, test `unseenByAnyone || needsYou`. A mention restores the
latest dismissed Inbox message for the tagged member without changing read status.
The mention clears when that member dismisses the thread’s last visible Inbox message.
A draft or reply leaves the thread in each member’s Inbox.

## Posting a note

When `canPost` is true, call `Collaboration/set` with `accountId`, optional `ifInState`
and a `create` map of up to 20 entries. Each value must include `threadId`, `clientId`
(a UUID) and a nonempty `body` of at most 4096 UTF-8 bytes after trimming. Optional
`mentions` contains up to 16 distinct IDs from `members`. Text alone cannot tag someone.

The response contains `accountId`, `oldState`, `newState`, `created` and `notCreated`.
On a lost response, retry with the same author, UUID and content to recover the note ID
without repeating the mention. Refresh a stale `ifInState` first. Reusing a UUID for different content returns `invalidProperties`.
Notes are append-only.

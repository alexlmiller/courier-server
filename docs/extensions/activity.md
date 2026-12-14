# Shared mailbox activity

Include `https://alexmiller.net/jmap/activity` in `using` for a shared account advertising
the capability. Read `Activity/query` with `{ accountId, after? }`. The default cursor is `0`.
The response contains `{ accountId, list }` in ascending sequence order, up to 200 rows.
Use the last `seq` as `after`. Keep cursors per login and mailbox. Gaps are normal.

| Field | Meaning |
| --- | --- |
| `seq`, `at` | Change sequence and Unix milliseconds |
| `actor` | `member:<id>` for a person, `agent:<member>:key:<id>` for their agent or `server` for background work |
| `requestedBy` | Actor who created the submission, or `null` if the creation row is unavailable or this is another kind of change |
| `kind`, `item` | `Email`, `Mailbox` or `EmailSubmission` and its ID |
| `op` | `c`, `u` or `d` for create, update or destroy |
| `detail` | Email `keywords`, `mailboxes` and optional [`draftReplaces`](#draft-edits), submission `{ state, email_id }`, or `null` |

Compare snapshots per item. Personal read status, stars and dismissals stay out of this
feed. Mailbox updates can reflect counts. For internal notes, mentions and thread status,
use [Collaboration/get](collaboration.md#reading-a-thread).

Only `accepted` confirms a send. Credit `requestedBy` or, on older servers, the actor on
the same submission’s creation row. `actor` on a status update identifies who recorded
the change. Treat `$answered` as a message flag.

Open `/admin/activity/` for the latest changes by members and agents. If access ends,
remove the shared account’s cached activity. Keep the personal account connected.

## Draft edits

When the shared account advertises `draftEdits: true`, include the activity capability
in `using` for both `Email/set` requests.

1. Set `draftReplaces` on the new draft’s create object to the previous Email ID.
   Confirm the new ID before removing the old copy.
2. Check the old copy is still a draft. Include `ifInState` and
   `draftReplacedBy: { "<oldId>": "<newId>" }` with `destroy` for cleanup.

Render the new Email’s `op: "c"` with `detail.draftReplaces` as **Edited a draft**.
Both copies must be drafts in Drafts at creation. Only matching cleanup by the
same member leaves the feed unchanged. Independent removals stay visible.
`Email/changes` still reports both operations.

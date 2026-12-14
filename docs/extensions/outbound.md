# Extension: outbound

- Capability: `https://alexmiller.net/jmap/outbound`
- Version: 1
- Status: shipped

Exposes the outbound state machine on
standard `EmailSubmission` objects, makes submission create idempotent, and announces the Sent copy
policy.

## Capability object

Session capability `{}`. For accounts with submission, the server replaces the client’s Sent
copy after acceptance. Check the selected account’s capabilities and mailbox rights separately.

Household accounts with `senderAccess: true` support `Sender/get { accountId }` with this
capability in `using`. The response has `accountId`, effective Identity objects in `list`,
ordered effective `addresses`, nullable `primary`, directory-approved `granted` addresses and
`sendEnabled`. Refresh before sending. Historical identities in `Identity/get` can no longer
be used once outside the effective list. An organizer can prepare a draft without submission.

For a shared account advertising `sharedDraftKey: true`, also send a `sharedDraftKey` of
32 lowercase hexadecimal digits on submission create. Preserve it across versions edited
by different people. Keep the separate idempotency key per attempt. A repeat of that attempt
returns the same submission. A competing submission for a different Email ID using the same
draft key fails with `invalidEmail` unless the first failed or was canceled.

## EmailSubmission properties

Server-set unless noted. All are returned by `EmailSubmission/get`.

| Property | Type | Notes |
| --- | --- | --- |
| `sendState` | `String` | `queued`, `held`, `sending`, `accepted`, `failed`, `unknown` or `canceled` |
| `sendError` | `String\|null` | Why the submission is `failed` or `unknown` |
| `sentEmailId` | `Id\|null` | The final Sent copy, once the job has created it |
| `idempotencyKey` | `String\|null` | Client-set on create, immutable. 1 to 128 characters |
| `idempotencyAliases` | `String[]` | Create only, never returned. Up to 4 more keys of 1 to 128 characters; needs `idempotencyKey` ([Idempotent create](#idempotent-create)) |

Create requires exactly one `From` header field holding one address (else `invalidEmail`), and
`envelope.mailFrom.email` must equal it, ignoring case (else `forbiddenMailFrom`). Without an
`envelope`, one is made from To, Cc and Bcc; an address there that can't be an SMTP path is
`invalidRecipients`. A malformed `envelope` is
`invalidProperties`: every address must be `local@domain` without spaces, angle brackets or
controls. `rcptTo` keeps the first of addresses that differ only in case. `FUTURERELEASE`
parameter names (RFC 4865) are matched in any case; a `HOLDFOR` or `HOLDUNTIL` with a `null`
value, or more than one of them, is `invalidProperties`.

When a queued submission is released, the create-time From and envelope checks run again against
the current `server.sendAs`. A submission that fails them is `failed` and returns to Drafts
without reaching the transport. Any other failure before the transport call (a message the
builder refuses, say) is `failed` too. A snapshot read that throws (an R2 error) puts the
submission back to `queued` and retries, up to 5 times over about half an hour, then fails it.

A daily-limit or quota answer defers the send only when it came from the transport. For Email
Service it is matched in the error text; for an SMTP relay only the reply codes and the command
they answered count ([RFC 3463](https://www.rfc-editor.org/rfc/rfc3463)): a transient `421`, or a
`452` or enhanced `4.4.5` from `MAIL FROM` on; a permanent reply only with enhanced `5.4.5` (a
daily sending quota) from `MAIL FROM` on. An enhanced code counts only when its class matches the
reply's. Any other relay refusal, such as `550 5.5.3` (too many recipients), fails the send.

An SMTP relay gets the same visible recipients as Email Service: To and Cc keep only envelope
recipients, so a Bcc-only envelope sends neither. The Sent copy shows the same To and Cc, and
lists every other envelope recipient in Bcc (the draft's Bcc recipients not in the envelope are
dropped). An inline part without a valid Content-ID goes as an attachment on both transports and
in the Sent copy.

Destroying an `accepted` submission whose Sent copy isn't written yet hides it; the Sent copy is
still written. If the `sentcopy` job goes dead (after 8 failures), the submission and its snapshot
blob are kept and the watchdog alerts once. The operator lists them with
`GET /admin/sentcopies` and resolves each with `POST /admin/sentcopies/<id>/retry` (runs the job
again) or `/discard` (gives up the copy; a hidden submission is then deleted). The daily `gc` job
deletes a hidden submission only once it has no `sentcopy` job at all.

A recipient becomes a contact (for [spam](spam.md) and [alerts](apns.md)) when a send to it is
accepted. Contacts are kept apart from submissions, so destroying one doesn't forget them.

`undoStatus` follows RFC 8621: `pending` for `queued` and `held`, `canceled`, else `final`.
Per-recipient results are in the standard `deliveryStatus`. `unknown` is never retried by the
server: the client shows it to the user.

## Idempotent create

Send a client-made `idempotencyKey` with each `EmailSubmission/set` create, and reuse it when
retrying a request whose response was lost.

- A create whose key or any of its `idempotencyAliases` matches an earlier submission's key or
  alias returns that submission in `created`, with its current `undoStatus` (`final` if it has
  since been destroyed, including one hidden while its Sent copy is written), and sends nothing.
  A new submission claims its aliases in the same transaction, so two creates whose key sets
  overlap make one submission. The MCP `send_email` tool uses this for its derived key: today's
  key with yesterday's as an alias. The key is checked before anything else, so the retry
  succeeds even if the original destroyed its draft through `onSuccessDestroyEmail`.
- `onSuccessUpdateEmail` and `onSuccessDestroyEmail` don't run again for a repeated create. Two
  creates in one request with the same key make one submission; its `onSuccess*` runs once, for
  either creation id.
- With the [tracking](tracking.md) capability, a repeat also returns `track` and
  `trackingState` (`notTracked` for a destroyed submission).
- Keys are unique per account, forever. They are kept in a ledger (table `idempotency`) that
  outlives the submission, so destroying a submission doesn't make its key reusable.

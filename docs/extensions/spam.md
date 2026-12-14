# Extension: spam

- Capability: `https://alexmiller.net/jmap/spam`
- Version: 1
- Status: shipped

Per-sender spam rules, learned from the owner's moves or set by hand, and the order ingest uses to
file mail. Clients without this capability use the standard junk contract below and get the same
learning. Code: `src/jmap/spam.ts`, `src/account/spam.ts`.

## Capability object

Session `capabilities`: `{}`. Account `accountCapabilities`: `{ "maxRules": 10000 }`.

## Keywords and the Junk mailbox

Standard [RFC 8621](https://www.rfc-editor.org/rfc/rfc8621#section-2) `$junk` and `$notjunk`
keywords plus the mailbox with role `junk`. An email is junk when it is in the Junk mailbox or has
`$junk`.

On `Email/set` update:

- Moving an email into Junk sets `$junk` and removes `$notjunk`.
- Moving it out of Junk into the Inbox sets `$notjunk` and removes `$junk`.
- Moving it out of Junk to any other mailbox without `$notjunk` is disposal: the server sets
  `$junk` (even if the patch removed it), records no correction and learns nothing. With
  `$notjunk` it is a rescue.
- `$junk` and `$notjunk` never stay together: the one the update added wins, also when only
  keywords change. Of a pair the email already had, `$junk` stays.
- `Email/set` create and `Email/import` refuse both together (`invalidProperties`, `keywords`).
- A keyword change never moves the email.
- Keywords and `junkReason` the server changed beyond the patch are returned in `updated[id]`
  ([RFC 8620 section 5.3](https://www.rfc-editor.org/rfc/rfc8620#section-5.3)); otherwise
  `updated[id]` is `null`.
- An email that becomes junk, or stops being junk, is a correction. The server records it with the
  actor, trains the incremental Naive Bayes model (`spam_token`, non-agent moves only), and upserts
  a `learned` rule for the email's From address: `junk` or `notjunk`. Only an email with one From
  field holding one address has a sender. It doesn't learn `junk` for a contact (an address a send
  was accepted for) or for the owner's own addresses (every Identity and `server.sendAs`), and a
  learned rule never replaces a `manual` one. Once 3 or more distinct senders on the same
  non-shared, non-own domain are marked junk (with no rescues or contacts on that domain), the
  server also learns a `@domain` `junk` rule; rescuing any message from that domain deletes a
  learned `@domain` `junk` rule. First human `$seen` on a non-junk email samples ham tokens for
  Naive Bayes. In shared inboxes, only the first human read of a delivery counts.

Ingest files junk in Junk with `$junk`. Junk isn't triaged and never alerts. An alert or an
incoming invitation (iMIP) whose email was moved to Junk or marked `$junk` before its job ran is
dropped.

## Type: SpamRule

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `sender` | `String` | no | yes | Required, unique (`alreadyExists`). A lowercase address or `@domain` |
| `verdict` | `String` | no | no | Required. `junk` or `notjunk` |
| `source` | `String` | no | no | `manual` (default) or `learned` |

Standard `/get`, `/changes`, `/set` and `/query` (filter by any property), as in
[settings](settings.md#methods). Over `maxRules` returns `overQuota`. A bad `sender`, `verdict` or
`source` returns `invalidProperties`.

The rule for an address is its own rule if one exists, otherwise its `@domain`'s.

## Email property `junkReason`

Read-only `String|null` on `Email/get` when listed in `properties`: why ingest filed the email as
junk, such as `blocked sender`, `dmarc=fail p=reject` or `score 5: dmarc=fail, …`. Cleared when the
email stops being junk.

## Ingest

For mail that would otherwise go to the Inbox, first match wins:

1. The DMARC-authenticated From address ([facts](facts.md)) has a `notjunk` rule: Inbox.
2. DMARC failed with policy `reject` or `quarantine`: Junk.
3. A From address, authenticated or not, has a `junk` rule: Junk, `blocked sender`.
4. The authenticated sender is a contact: Inbox.
5. Score (heuristics + incremental Naive Bayes), Junk at 3 or more:
   - `dmarc=fail` with any policy: +2
   - `spf=fail`: +1
   - `Authentication-Results` present with none of DMARC, DKIM or SPF passing: +1
   - a From display name holds an address on another domain than its From address: +2
   - a From display name names a brand (paypal, apple, amazon, microsoft, chase, wells fargo, bank
     of america, netflix, docusign, usps, fedex, ups, dhl, coinbase) as a whole word, and the From
     didn't pass DMARC: +3. Ambiguous personal or club names such as Chase Kim or Apple Orchard
     Club score +1 unless they also suggest a brand service. An authenticated From on another
     domain scores +1. A domain is
     the brand's when a label of its registrable part (the last two labels, three under a
     two-letter country code such as `co.uk`) equals the brand: `mail.paypal.com` is,
     `paypal-verify.example` and `paypal.evil.example` aren't.
   - high-abuse TLD (`.xyz`, `.top`, `.click`, `.loan`, etc.): +2 when unauthenticated, +1 when
     authenticated
   - non-freemail From with freemail `Reply-To` (and no `List-Id`/`List-Unsubscribe`): +2
   - a strong combination of scam signals in the first 256 characters each of subject and
     preview scores +3 once. Examples include a windfall with an upfront fee or an investment
     guaranteeing large gains. Direct requests to return passwords, sign-in codes or gift
     card numbers require non-bulk mail. A list header does not exempt otherwise strong
     financial scams or abusive mass sales pitches. Skip replies,
     forwards, apparent quotations and common warnings for this check.
   - otherwise, a scam/phishing/pharma/casino subject, or cold-outreach/SEO subject (without list headers): +2
   - Unicode mathematical-symbol obfuscation in subject (4+ characters): +2
   - IP-literal or URL-shortener link in unauthenticated non-list body: +1
   - per-mailbox Naive Bayes (`spam_token`, active once 5+ junk and 15+ ham emails are learned;
     pruned to 20,000 tokens in daily GC): +3 at `P >= 0.96`, +2 at `P >= 0.88`

   Every From address counts, not just the first. The initial rules add no training
   counts. Inbox or Junk placement alone does not teach the model.
6. The [hybrid filter](#hybrid-filter) can file remaining mail in Junk. Otherwise use Inbox.

## Hybrid filter

New and upgraded mailboxes use this filter on new deliveries. Set the mailbox
[Setting](settings.md) `server.hybridSpam` to `false` to stop hybrid decisions and training.
This keeps the last profile and leaves existing messages in place. Move mistakes back to
Inbox to correct them before [Junk expires](#retention). Sender rules and Naive Bayes
learn immediately. The `spam-train` job refreshes the profile daily.

The filter uses an authenticated exact From address for history. It protects prior
correspondents from verified Gmail Sent, a starred non-Junk sender, or a sender with two
non-Junk threads including one kept outside Trash. Conflicting Junk evidence cancels
star and thread protection. Two Junk threads without contrary evidence flag a sender.
Existing contacts and accepted Courier recipients are checked in step 4.

The [public starter](../../THIRD_PARTY.md#spam-starter) needs at least two heuristic
points to file mail on its own with the rules. After at least 5 Junk and 15 non-Junk
examples, the filter also checks a similarity model and boosted trees. A similarity
score of 0.85 suffices. At 0.50 either model needs the other model or a starter warning
with supporting risk signals. These scores are thresholds, not estimated probabilities.
`junkReason` names the deciding evidence. An unreadable profile skips this step.

Each mailbox fits at most 512 distinct samples from recent deliveries, imports and
corrections. It uses the latest human Junk correction, human engagement with non-Junk
mail and connected Gmail API labels. Gmail's Spam label is independent of Trash.
Disposal alone, message-supplied labels, agent activity and automatic filings do not
train this filter. Unlinking or purging a Gmail source clears the derived profile.
Numeric features and exact sender history stay in the mailbox and its normal backups.
Scoring needs no hosted inference, URL fetches, or external reputation service.

## Retention

The daily GC job destroys emails that are only in Junk and were received more than Setting
`spam.retentionDays` days ago, at most 500 per run. Each destroy writes a tombstone, like any
other. The value is a JSON number, a safe integer of 0 or more; `Setting/set` refuses anything else
with `invalidProperties`. No Setting means 30 days, `0` keeps junk. A stored value that isn't valid
(written by an older release) suspends deletion until it is fixed.

## MCP `mark_spam`

`block` writes a `manual` rule for the From address (or `@domain`) of each email the move updated,
in one account transaction, so any number of senders fits. An email without one From field
holding one address, or from one of the owner's own addresses or domains when marking spam, is
listed in `skipped` with a reason. `rules` lists only senders that have the rule afterwards;
`ruleErrors` lists the rest (over `maxRules`), or why the rules step failed. The moves in
`updated` are committed either way. The step is audited as `SpamRule/block`.

## Push

`StateChange` includes `SpamRule`, and the Email changes from each move.

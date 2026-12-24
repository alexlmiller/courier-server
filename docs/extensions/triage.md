# Extension: triage

- Capability: `https://alexmiller.net/jmap/triage`
- Version: 1
- Status: shipped, label-only

What the server's triage rules found about each email, and the threads the owner owes a reply on.
## Capability object

Session `capabilities`: `{}`. Account `accountCapabilities`:

| Property | Type | Notes |
| --- | --- | --- |
| `rulesVersion` | `UnsignedInt` | Version of the rules now running |
| `mode` | `String` | `label-only`: triage sets keywords and properties, and never moves or deletes mail |
| `orders` | `Boolean` | `true` enables [order history](#order-history) on personal accounts |
| `inboxSplits` | `Boolean` | `true` enables [Inbox splits](#inbox-splits) |

## Inbox splits

Include this capability in `using` for both calls. Only personal accounts advertise
`inboxSplits`. Each shared inbox has its own JMAP account.

- `InboxSplit/get` returns read-only `{id, name, hasUnread}` entries in tab order. It uses the
  [active splits](#contextual-splits-and-methods) with `mac: "tab"`, including Important
  and categories, then appends `other`. The boolean `hasUnread` is true if any
  conversation in the split has an unseen, non-draft message in any mailbox. Refresh on
  `Email` or `Setting` changes. The returned state covers both.
- `Email/query` accepts `filter: {inSplit: "<id>"}` with an ID from that list. An unknown
  ID returns `invalidArguments`. Without the capability the filter returns `unsupportedFilter`.
  Only Inbox messages match. Use `collapseThreads: true` to page conversations.

Every Inbox message in a conversation matches the same splits. When Important is visible,
`$important` on any Inbox message puts the conversation there exclusively. Otherwise each
assigned category on an Inbox message matches its tab by category slug or split ID. Legacy
`alert` and `bulk` also match Dev and Marketing. Other holds conversations without a visible
match, including untriaged mail. This filter uses stored decisions and skips client-side rules.
Its query state covers both Email and Setting changes.

## Email property `triage`

Read-only, returned by `Email/get` when listed in `properties`. Null for junk and for mail
ingested before triage existed.

| Property | Type | Notes |
| --- | --- | --- |
| `importance` | `String` | `high`, `normal` or `low`. `high` is reserved for sign-in codes/links, known contacts (not bulk or role senders), high-priority GitHub reasons, actionable notices, matched delivery bounces and `alert` overrides |
| `reason` | `String` | Short, naming the rule that fired, such as `known contact`, `GitHub: review requested`, `alert resolved`, `pitch address` |
| `category` | `String` | Built-in or custom category slug. The visible Other split includes unclaimed mail of any category. |
| `rollupKey` | `String\|null` | Emails with the same key belong together: `github:<owner>/<repo>#<n>`, `grafana:<alert name>` |
| `keyFacts` | `KeyFact[]` | Up to ten `{kind, value, linkKind?}` objects. Kinds are `code`, `loginLink`, `tracking`, `order` and `total`. Values are at most 64 characters except for whole HTTPS links of up to 1,024 characters. Link kind defaults to `signIn`. |
| `cards` | `MessageCard[]` | Ordered [reader cards](#reader-cards). An empty array means no special display. Older servers may omit the field. |
| `order` | `Object` | Optional [order history](#order-history) across conversations. |
| `messageType` | `String` | Optional structured notice type for general split grouping (e.g. `review_requested`, `ci_run`, `alert_firing`, `alert_resolved`) |
| `subjectKey` | `String` | Optional grouping subject key (e.g. `owner/repo#12`, alert name) |
| `state` | `String` | Optional lifecycle state (`open`, `merged`, `closed`, `failing`, `cancelled`, `firing`, `resolved`) |
| `replyAsk` | `String\|null` | The sentence that asks the owner for something |
| `rulesVersion` | `UnsignedInt` | The rules version that produced it |
| `modelVersion` | `UnsignedInt` | Present when a live learned model changed the soft-rule verdict |
| `modelProb` | `Number` | Probability from the live model when it acted (`reason` shows e.g. `learned: marketing (0.93)`) |

`high` also sets the `$important` keyword ([RFC 8457](https://www.rfc-editor.org/rfc/rfc8457)) at
delivery, so clients without this capability see it.

## Settings

| Key | Value | Used for |
| --- | --- | --- |
| `alerts.senderOverrides` | Object: address or `@domain` -> `"alert"` \| `"quiet"` | Per-sender importance override ([apns](apns.md#alert-policy)) |
| `triage.senderCategory` | Object: address or `@domain` -> category | Per-sender category override (exact address beats `@domain`). Written by sender-scope `TriageCorrection` |
| `triage.alertSenders` | Array of addresses or `@domain`s | Extra senders whose `[FIRING:n]` / `[RESOLVED]` mail is classified as a dev alert |
| `triage.pitchAddresses` | Array of addresses | Recipient addresses (checked against envelope `rcptTo` plus `To`/`Cc`, so Bcc pitches match) classified as `pitch`. Empty by default |
| `triage.devSenders` | Array of addresses or `@domain`s | Extra dev-tool senders classified as `dev`, merged with the built-in list (`@github.com`, `@gitlab.com`, `@sentry.io`, `@vercel.com`) |
| `triage.machineDomains` | Array of `@domain`s | Extra domains whose non-owner, non-contact, non-pitch senders are classified as `dev` (`own-domain service`), alongside `PRIMARY_DOMAIN` |
| `triage.privateDomains` | Array of domain names, default `[]` | Exclude participants at these domains and their subdomains from hosted inference and examples. Manage in Mail → Sorting. Agents cannot edit exclusions. |

## Rules

First match wins. All sender-based rules and all key facts need a `From` that passed DMARC
(`authResult`, [facts](facts.md)). Every pattern is bounded, and mailcore caps the subject at 2,048
bytes.

1. An authenticated [account challenge](#sign-in-links) takes precedence over mute and
   sender categories. Only confirmed actions can issue a login push. The server clears
   Important and marks the message read on use or after an hour. Password resets have
   no timeout. An explicit Important pin takes precedence.
2. Sender override `quiet` in `alerts.senderOverrides`: `low` (`other`). Sender override `alert`
   raises importance to `high` while keeping the `category` and `rollupKey` from the rules below.
3. **Sender category:** authenticated sender matching `triage.senderCategory` (exact address beats
   `@domain`): sets that `category`, `reason` `sender category`, with `importance` `low` for
   `marketing`/`newsletter`, `high` for `code` or known-contact `person`, and `normal` otherwise.
4. **Dev, GitHub:** any authenticated `@github.com` sender (regardless of `List-Id`/`Precedence`)
   is `dev`. `X-GitHub-Reason` in `mention`, `team_mention`, `review_requested`, `assign`,
   `security_alert` is `high`; `ci_activity`, `subscribed`, `push`, `your_activity`, `state_change`
   or an Actions run subject (`Run failed:`, `PR run failed:`, `Run cancelled`) is `low`; otherwise
   `normal`.
5. **Dev, alerts:** `[FIRING:n] Name` (`normal`, `alert firing`) or `[RESOLVED] Name` (`low`,
   `alert resolved`) with category `dev` when the sender is a `grafana.com`/`grafana.net` host,
   listed in `triage.alertSenders`, has local part `grafana`/`alertmanager`/`prometheus`, or is on
   one of the owner's own domains (`server.sendAs`).
6. **Dev, other:** sender in `triage.devSenders` or the built-in dev list (`normal`).
7. **Dev, own-domain service.** A sender on `PRIMARY_DOMAIN` needs a role or service
   address, bulk headers or a routing test marker. A sender on a configured
   `triage.machineDomains` domain qualifies directly. Exclude the owner's own addresses,
   contacts and pitch addresses. Assign `dev`, with low importance for routing tests.
8. **Group notices.** Moderation spam reports are low-priority Other. Portfolio list
   updates on an owner domain are transactional.
9. **Pitch:** delivered to an address in `triage.pitchAddresses` (envelope `rcptTo`, `To` or `Cc`),
   from a sender that is not a known contact and not a machine sender (group forwards whose `From`
   is the pitch address itself still match): `pitch`, `normal`.
10. **Known contact:** the owner has sent to the authenticated address (or it is in CardDAV
    `contact_email`), and the message is not bulk and not from a role/no-reply address: `person`,
    `high`.
11. **Actionability upgrade:** DMARC-authenticated non-notifier,
    non-promo service mail without List-Id demanding immediate action (payment/card failures such as
    declined charges or expired cards, password changes or suspicious activity,
    service outages, flight or delivery disruptions, domain or certificate expiration,
    disputes or final notices) is `transactional`, `high` (`action required: …`).
    Important takes priority over Commerce. Inbound delivery bounces matching a recent outbound send likewise upgrade to
    `transactional`, `high` (`delivery bounce`).
12. **Conversation.** Keep non-bulk personal replies, invitations and human mail about a
    purchase outside Commerce and Marketing. Use `person` for authenticated senders.
13. **Commerce.** Prefer evidence of an actual order, charge, return, reservation or shipment
    over sales copy and list headers. Consider the subject and, for authenticated mail outside
    replies, the first 400 characters of the preview. A carrier’s daily digest also qualifies.
14. **Editorial and offers.** Distinguish editorial issues from campaigns advertising a
    product, discount or abandoned cart. Strong offers beat generic topic words like “flight”.
    List and sender hints help distinguish a recurring newsletter from a promotion.
15. **Fallback.** Check other transactional subjects, automated reports, mailing lists, bulk
    promotions and commercial addresses. A generic no-reply address alone does not indicate
    Commerce. Unclaimed mail goes to Other.

The local model may adjust rules 12–15. It cannot override the earlier rules.
Starter decisions use no personal training examples. Each account learns from its own
[signals and corrections](#signals-and-corrections).

**Reply ask:** the email is to one of the owner's addresses in `To`, from an authenticated sender
that isn't the owner, isn't bulk, isn't a role/no-reply address or muted, and isn't a sign-in code
or sign-in link, and its own text (above the quote and signature, with URLs removed) has a question
or a request. The first question wins, else the first request.

### Reader cards

Use `category`, `rollupKey` and `importance` for organization. Render each recognized card
from its referenced data. Ignore unknown kinds and actions. Missing or ambiguous data
disables that action. Cards never grant access or carry executable instructions.

| `kind` | Fields | Data and behavior |
| --- | --- | --- |
| `authentication` | `purpose` is `signIn`, `verify` or `reset`. `actions` lists `copyCode` or `openLink` or both | Use the corresponding `code` and `loginLink` facts only on explicit user action. Show the destination host. Ignore legacy probable facts. |
| `calendar` | None | Request [`calendarEvent`](facts.md) with the facts capability. Only the calendar processor determines whether an update was applied. A missing result is unconfirmed. |
| `purchase` | `fields` lists any of `order`, `total`, `tracking` | Display matching facts. |

The server builds cards in `src/triage/treatment.ts` at delivery, import and re-sort.
A calendar part takes precedence over login actions. Purchase fields can coexist with
other cards. Privacy restrictions are stored independently of visible cards and split changes.
Existing rows with no cards withhold credential facts until reprocessed. An upgrade
re-sorts the Inbox. Archived mail may still have the old classification.

### Order history

Read `Email.triage.order` on each matching email. Cache by account and opaque `id`.
Use the highest `version` within the current Email state epoch. New evidence,
reassignment and permanent deletion invalidate surviving members via `Email/changes`.
On upgrade the account scans the preceding 30 days once, including Archive and Trash.
This local job leaves folders, keywords, threads and routing decisions intact.

| Field | Meaning |
| --- | --- |
| `id`, `version`, `status` | Stable group key, integer revision and aggregate fulfillment state. |
| `merchant`, `orderNumber`, `orderUrl`, `itemSummary`, `itemCount`, `total`, `eta` | Optional display data. Amounts and estimates are text. |
| `shipmentOnly`, `possibleOrders`, `partial` | Shipment without one verified order, optional candidate references for display only, and incomplete shipment evidence. |
| `shipments[]` | Carrier, tracking and status with optional `trackingUrl`, `itemSummary`, `itemCount`, `eta` and distinct date strings in `estimates`. |
| `messages[]` | Newest first. Each has `emailId`, `threadId`, `receivedAt` (UTC), `subject` and `status`. Optional `sender`, `eta` and `tracking` (array of numbers as strings). |

Statuses are `confirmed`, `processing`, `partiallyShipped`, `shipped`, `inTransit`,
`outForDelivery`, `readyForPickup`, `partiallyDelivered`, `delivered`, `delayed`,
`deliveryFailed`, `actionRequired`, `partiallyCancelled`, `cancelled`, `returnRequested`,
`returned`, `refunded` and `unknown`. Treat future values as `unknown`.

The server joins an authenticated store and exact order reference. Carrier mail
requires an exact carrier and tracking number with one matching order. Ambiguous
shipments stand alone. Missing evidence and groups over 48 messages fall back to
ordinary mail. Never fetch a URL to determine membership or delivery state.

In Commerce, show matched mail once in the order rollup. Keep the actual status
visible and bold unread orders. Derive active and unread from mailbox membership
and `$seen`. Exclude Trash from counts and actions. Archive with `Email/set` on
matched Inbox IDs only, preserving other labels and unrelated thread members.
A new matched Inbox email makes the order active again. Keep full search available.

### Sign-in links

Require an account challenge bound to one distinct code or one token-bearing HTTPS
link per action. The target must be the authenticated sender domain or a subdomain.
Courier never fetches links to test them. Generic sign-in navigation, account number
fragments, alternate document access, conference details and completed sign-in notices
do not qualify. Security alerts can independently be Important. An optional payment
update link in a reminder does not establish a failed payment.

Ambiguous credentials get no action or timer. The broader privacy check still blocks
hosted inference and automatic routing, including after a dismissal.

## Type: ReplyOwed

One per thread the owner owes a reply on.

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `threadId` | `Id` | no | yes | Required. Must exist. One per thread (`alreadyExists`) |
| `emailId` | `Id\|null` | yes | no | The email that asks, or the newest one for a manual mark |
| `ask` | `String\|null` | yes | no | The asking sentence. Null for a manual mark |
| `source` | `String` | yes | no | `inferred` or `manual` |
| `since` | `UTCDate` | yes | no | When it opened |

Standard `/get`, `/changes`, `/set` and `/query` (filter by `threadId`), as in
[settings](settings.md#methods). Create marks a thread as needing a reply; destroy marks it done.

**Server behavior:**

- A new email with a reply ask opens one, or moves an open one to the newer email.
- It is destroyed when the owner's own authenticated mail arrives in the thread, when a send from
  this server into the thread is accepted and the owed email arrived before the submission was
  created, when an `Email/set` mailbox change leaves no email of the thread in the Inbox
  (archive), or when its email or thread is destroyed.
- Duplicates (`duplicateOf`, [facts](facts.md)) never open one.

## Type: TriageCorrection

Create-only (`/get`, `/changes`, `/query`, `/queryChanges`, `/set` with `create` only; `update` and
`destroy` return `forbidden`). Records an explicit user correction in `triage_correction` with the
calling actor, updates the email's `triage` row immediately (`reason: "corrected"`, category
`marketing` for `kind: "unsubscribed"` without an explicit category, and `$important` when
`importance` is set), and appends an `Email` update to `changes`.

Owner and device per-email `category` and `unsubscribed` corrections win over re-triage and the
live model: the latest owner/device correction's category is kept with `reason: "corrected"`.
Agent corrections do not get this protection.

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `emailId` | `Id` | no | yes | Required. Must exist |
| `category` | `String\|null` | no | yes | Valid triage category slug (built-in or active `server.splits` split) |
| `importance` | `String\|null` | no | yes | `high`, `normal` or `low` |
| `trainCategory` | `Boolean` | no | yes | Default false. Requires the [train grant](#agent-triage), a category and no kind |
| `scope` | `String` | no | yes | `email` (default) or `sender`. `sender` writes `triage.senderCategory` and clears matching pending suggestions |
| `kind` | `String\|null` | no | yes | `unsubscribed`, `code-used`, `not-a-code` or `is-a-code` |
| `createdAt` | `UTCDate` | yes | yes | |

Supply at least one of `category`, `importance` or `kind`. For a mistaken credential,
create `{emailId, kind: "not-a-code"}`. It removes login actions across re-sorts and
preserves other facts. An owner or device dismissal also suppresses the same normalized
subject and preview template from that authenticated address for up to 90 days.
`code-used` records use. Neither use nor `is-a-code` authorizes future shortcuts.

## Type: TriageSuggestion

Server-created, readable and destroyable by clients (`/get`, `/changes`, `/query`, `/queryChanges`,
`/set` with `destroy` only; `create` and `update` return `forbidden`).

| Property | Type | Server-set | Notes |
| --- | --- | --- | --- |
| `id` | `Id` | yes | |
| `sender` | `String` | yes | Lowercased sender address |
| `category` | `String\|null` | yes | Suggested category |
| `importance` | `String\|null` | yes | Suggested importance |
| `evidence` | `String` | yes | Human-readable reason (e.g. last 5 messages trashed unread, or 3 agreeing corrections) |
| `createdAt` | `UTCDate` | yes | |

- **Accepting:** create a `scope: "sender"` `TriageCorrection` for an email from that sender.
- **Dismissing:** destroy the `TriageSuggestion`; the server suppresses the same `(sender, category,
  importance)` suggestion for 90 days.

## Type: TriageReport

Read-only (`/get`, `/changes`, `/query`, `/queryChanges`; no `/set`). Written once per nightly
`triage-train` training or promotion-gate run (newest 90 kept by `gc`).

| Property | Type | Notes |
| --- | --- | --- |
| `id` | `Id` | |
| `createdAt` | `UTCDate` | |
| `rulesVersion` | `UnsignedInt` | Active rules version |
| `liveVersion` | `UnsignedInt\|null` | Currently live model version |
| `shadowVersion` | `UnsignedInt\|null` | Currently shadowing model version |
| `evaluatedVersion` | `UnsignedInt\|null` | Model version evaluated in this run |
| `gateDecision` | `String` | `shadow-started`, `shadow-waiting` (holdout below minimum, re-checked nightly), `promoted`, `retired` (gate failed), `retired-insufficient-holdout` (still below minimum after 14 days), or `no-data` |
| `gateReason` | `String\|null` | Short explanation of the gate outcome |
| `trainCount` | `UnsignedInt` | Training examples used |
| `holdoutCount` | `UnsignedInt` | 14-day weighted holdout examples evaluated (minimum 30 labeled emails, including at least 5 Important, before a promotion/retirement decision) |
| `metrics` | `Object` | `{ baseline, candidate }` with weighted `importantPrecision`, `importantRecall`, `laneAccuracy`, `categoryAccuracy`, weighted counts, `total`, and `importantCount` |
| `confusion` | `Object` | Lane confusion matrix (`actualLane -> predictedLane -> count`). Marketing and newsletters are scored separately |
| `topMisses` | `Object[]` | Up to 20 misses grouped by sender: `{ sender, subject, predicted, label, count }` (no body text) |

## MCP tool: `triage_report`

Read-only MCP tool (`annotations.readOnlyHint: true`) that queries the newest `TriageReport` over
JMAP and returns `{ report }` (or `null` before the first training run).

## Signals and corrections

The server logs behavioral signals in `triage_signal` (pruned after 365 days by daily `gc`) and
updates per-sender counters in `triage_sender` inside the same `AccountDO` transaction as each
action:

- `seen` (when `$seen` is set; `value` = ms since `received_at`), `flagged`, `snoozed`, `archived` /
  `trashed` (Inbox moves out; `value` = `read` or `unread`), `replied` (owner's authenticated mail
  or accepted send in the thread, recorded on the latest email from someone else), `junk` /
  `notjunk`, and `ignored` (written by daily `gc` / `triage-ignored` for triaged mail never `$seen`
  after 7 days that then left the Inbox).
- Explicit corrections are logged in `triage_correction` (from `TriageCorrection/set`, `$important`
  edits, and `ReplyOwed` creates/destroys) with the actor (`owner`, `device:<client>`, or
  `agent:<client>`). Agent actions retain their actor and never increment
  `triage_sender` counters. Only [opted-in category labels](#agent-triage) can enter training.

## Re-triage job

When `RULES_VERSION` advances past the last finished version recorded in `meta.triage_rules_version`,
`AccountDO` enqueues a `retriage` job through the `job` table.
Each run processes up to 200 Inbox emails (newest first) with no `triage` row or
`rules_version < RULES_VERSION` within a 10 s wall-time budget and re-enqueues itself until done.

- Re-parses each message from its stored blob and re-extracts sign-in links using the receipt's
  envelope `rcpt_to` when present.
- Upserts the `triage` row (always keeping `rules_version` current) and appends an `Email` update
  to `changes` only when the triage fields or `$important` changed, so a forced re-run doesn't make
  clients refetch unchanged mail.
- Automatic rules upgrades keep unrelated hosted choices and eligible groups without
  making a hosted request. Explicit re-sorts recompute the category.
- Preserves owner and device per-email `category` corrections and `unsubscribed` (category
  `marketing`), applying the latest correction's category and keeping `reason` as `corrected`
  without letting rules or the live model overwrite it. Agent corrections are not protected.
- Sets or clears `$important` to match the new importance unless `triage_correction` has an
  `important` or `not-important` row for that email.
- Never sends push alerts, creates `ReplyOwed`, moves mail or deletes anything.
- Manual trigger (behind Cloudflare Access): `POST /admin/triage/retriage` (re-triages every Inbox
  email, for example after changing `triage.pitchAddresses`, `triage.devSenders` or
  `triage.machineDomains`; pass `{"force": false}` to limit to missing or older rows). Returns `202`
  with `{"queued", "rulesVersion"}`.

## Type: MarketingDigest

Daily recap of `marketing` mail in the Inbox (`src/triage/digest.ts`), stored via `x_object` under
`https://alexmiller.net/jmap/triage`. Standard `/get`, `/changes`, `/query`, `/queryChanges` and
`/set` (clients may update `dismissed` or destroy; create is server-only), plus
`MarketingDigest/generate` (optional `windowHours`, default `24`, clamped `1..168`) to build or
refresh today's recap on demand. Both paths require an enabled Marketing split. With Marketing
off, `generate` returns `digest: null`. Without hosted consent, digests use local subjects and
ranking only.

| Property | Type | Notes |
| --- | --- | --- |
| `id` | `Id` | Server-set |
| `date` | `String` | `YYYY-MM-DD` (UTC), unique per account |
| `windowStart`, `windowEnd`, `createdAt` | `UTCDate` | Window covered and generation timestamp |
| `totalCount`, `eligibleCount`, `vetoedCount` | `Number` | Counts of marketing emails in the window |
| `aiUsed` | `Boolean` | True when Workers AI produced validated JSON summaries |
| `dismissed` | `Boolean` | Writable by clients (`false` by default) |
| `highlights` | `Object[]` | Up to 5 `{ emailId, threadId, sender, subject, summary, reason }` picks (plain text) |
| `items` | `Object[]` | `{ emailId, threadId, sender, subject, summary }` for each email in the window |

**Protected-class veto (fail-closed, before marketing digest inference):** an email is eligible only when
it is non-junk, in the Inbox, classified `marketing`, has a `receipt`, passes aligned DMARC, has no
known contact (`correspondent` or CardDAV `contact_email`) and no private domain
(`triage.privateDomains`) among its From, To, Cc, Bcc, Reply-To, envelope and delivery headers, has no extracted key facts or protected subject (receipts, orders,
travel, security, sign-in, medical, legal), has no sender `alert` override, and belongs to a thread
that never had `ReplyOwed` or owner participation. Every AI batch is audited in `AuditEntry` with
the cleared email ids and `RULES_VERSION`. Output is stripped to plain text (no HTML or URLs);
invalid JSON falls back to subjects only.

**Schedule:** runs once per day via `AccountDO.tick()` once UTC hour reaches Setting
`triage.marketingDigestHourUtc` (integer `0..23`, default `15`; set `"off"` to disable). Skips
creating an empty digest when no marketing mail arrived in the last 48 hours. Retains the 14 most
recent digests.

## Contextual splits and methods

Capability `accountCapabilities["https://alexmiller.net/jmap/triage"]` advertises
`contextualSplits: true`. Active splits and rollups come from Setting `server.splits`
([settings](settings.md#server-keys)); `Email.triage` also carries optional `rollupId`,
`splitsVersion`, `aiModel`, and `aiConfidence`.

### Courier contract

Read `starterVersion: 1`, `splits` and enabled `presets` from `Triage/classifications`.
Cache the full list per principal and mailbox, including disabled entries. Prefer
`server.splits` over legacy `courier.lanes`. A saved empty list is intentional.
Never merge defaults into a saved list. Preserve custom defaults and exclusions when migrating.

Without a saved layout, Important is enabled and Other collects unclaimed threads.
Marketing and Commerce start disabled. Each shared inbox appears as
[one split](../run.md#shared-inboxes) by default.

- `enabled` defaults to `true` for legacy entries. Enabling an existing entry changes only
  that field. Add a missing preset explicitly. Commerce (`receipts`, `category:transactional`)
  starts with an editable `shipping-updates` subject rule. A deleted group stays deleted.
- Ignore disabled splits for display, hosted choices, split training and category routing.
  `mac` and `iPhone` allow `tab`, `list`, `stack` and `hidden`. Hidden affects display only.
  Apply per-member display preferences locally in a shared mailbox.
- Evaluate visible splits over Inbox threads. A message matching `overrides.never` cannot
  match that split. Otherwise `overrides.always` or the display rule suffices. Important
  suppresses categories. An `onlyHere` category suppresses nonexclusive categories. Compute
  Other from threads with no visible category or Important match. Never store an `other` split.
- Within each parent, use the first enabled rollup matching a rule or contextual `rollupId`.
  Expanding a group reveals the original threads. Rule placement requires no hosted service.
- Use `Setting/set` with `ifInState` from the Setting collection. On conflict, reload before
  applying a draft. Undo writes the previous list with the new state, or destroys the first
  override. `splitsVersion` describes classifier inputs and is separate from Setting state.

### Sorting rules

Set `overrides.always` and `overrides.never` on a category in `server.splits`. For example,
`always: 'from:@example.org and subject:"invoice"'` with `never: 'subject:"reminder"'`.
Keep the split’s `rule` for display. Preserve unrelated rules and splits on save.

An explicit correction, a confirmed login or a sender category takes precedence over
automatic sorting. The first enabled category matching `always` wins unless its `never`
also matches. A veto applies only to that split. Local and hosted predictions must
respect it. Grouping can still run inside a fixed category.

### Processing

All hosted calls require `server.hostedProcessing: true` and deployment support. Configure
private domains before enabling it. The address check covers participants, including
envelope addresses. It does not scan message text for domain names.

- **Decisions**. One Clef 2 request chooses the category, whether a direct action is needed,
  and one group or none for each split with contextual groups. The server accepts only the
  chosen category’s group. Unmodified built-ins use short criteria. Edited splits use the
  saved name, description and exclusions. A split below 0.6 falls back to Other or the
  existing personal classification. Important promotion requires both category and action
  scores of at least 0.85 plus the existing sender, bulk and split checks.
- **Newsletters**. Only an enabled newsletter split offers that contextual choice. A score
  below 0.95 keeps Other or the existing personal classification. Eligible live deliveries
  and deliberate moves can trigger a configured forward. Historical imports never forward
  through category rules. See [automatic forwarding](settings.md#automatic-forwarding).
- **Import**. Ordinary `Email/import` applies local rules to Inbox mail without spending AI
  credits. To opt in for one batch, check `contextualImport: true` on the triage account
  capability, include `https://alexmiller.net/jmap/triage` in `using` and pass `contextual: true`
  alongside `emails`. The same agent grant and version checks apply as for `Triage/retriage`.
  An import stays out of hosted grouping, previews, examples and digest prompts until opted
  in. An explicit owner/device move into Inbox or split correction there opts in that message.
- **Re-sort Inbox**. Courier and the admin page use `Triage/retriage` to include prior imports.
  Done (Archive), Sent, Snoozed, Trash, Junk and Drafts are excluded, including messages also
  filed in Inbox. Recheck membership before writing. No alert is replayed. Automatic rules
  refresh, preview and roll-up maintenance never trigger routing. The daily budget
  can spread catch-up over several days.
- **Grouping**. A corrected or forced split stays fixed. When it has enabled rollup descriptions,
  the server sends only that split’s choices and a sanitized sender, list, subject and preview to
  Clef 2, with a no-match choice. A match needs a probability of at least 0.8. Only `rollupId`
  and `splitsVersion` change. Editing contextual rollups refreshes affected Inbox groups in pages.
  Deterministic rules still run in Courier. Login, junk and private-domain exclusions apply.

- **`Triage/previewSplits`**: `{ accountId, splits?, limit?, device? }` (read-only, up to 25 newest Inbox
  messages). Leaves classifications unchanged. When semantic AI is enabled, eligible calls use
  the daily budget and create `triage_preview` audit entries. Prompts include addressing and
  relationship signals, the subject and up to 1,500 body characters. Owner correction examples
  must independently pass the current private-domain, junk and login checks. Returns
  `{ accountId, splitsVersion, model, items, counts, overlap }`. `device` is `mac` (default)
  or `iPhone`. `counts` maps split IDs to sample placements. `overlap` counts messages
  matching multiple splits before precedence. Each sample includes `matches` (IDs),
  `placements` (`id`, `name`, `rollupId`, `rollup`), `reason` and `changed`. Local previews
  include imports. Counts refer to individual messages in the sample.
- **`Triage/retriage`**: `{ accountId, force?, contextual?, splitsVersion? }` (see [agent triage](#agent-triage)). Enqueues a background Inbox re-triage job (default `force: true, contextual: true`)
  that preserves owner/device corrections and never replays alerts. Re-sorting never
  forwards, moves or deletes messages.
- **`Triage/classifications`**: `{ accountId, limit? }` (read-only, up to 200). Returns recent
  classified emails plus `starterVersion`, `presets`, `splits`, `agentScopes`, `splitsVersion`, `dailyBudgetUsed`, `dailyBudgetLimit`
  and `aiStatus`. Each of `classification` and `grouping` reports `model`, `lastSuccess` and `lastFailure`
  (Unix milliseconds or null). `dailyBudgetUsed` counts decision attempts including failures.
  `dailyBudgetLimit` is null because there is no request quota. `aiBudgetPaused` reports an observed
  gateway spend rejection until UTC midnight. Cloudflare maintains the dollar balance.

## Agent triage

The owner or a device grants independent scopes via [`server.triageAgents`](settings.md#server-keys).
Check `Triage/classifications` through the MCP `jmap` tool for the calling key's scopes.

- `splits` allows `Setting/set` to create or update `server.splits`, including rollups.
  Preview the proposed array with `Triage/previewSplits` and use `ifInState` when saving.
  Agents cannot destroy the setting or edit grants.
- `retriage` allows `Triage/retriage`. Supply the active `splitsVersion` from the preview.
  A missing or stale version returns `stateMismatch`. The check runs at enqueue time.
- `train` allows `TriageCorrection/set` with `trainCategory: true` on individual creates.
  Example create value: `{"emailId":"e123","category":"dev","trainCategory":true}`.
  The correction applies immediately. Only its category can enter nightly training.
  An owner/device correction for the same email takes precedence. To endorse an agent label,
  submit the category from an owner/device client. This records a separate human correction.
  Removing a grant blocks future submissions and leaves recorded labels intact.

## Push

`StateChange` includes `ReplyOwed`, `TriageCorrection`, `TriageSuggestion`, `TriageReport` and
`MarketingDigest`. A triage result is written with its Email (and updated via `Email` changes
during re-triage and corrections), so it needs no change type of its own.

### Daily review

Owner and device clients check the triage account capability for `splitReview: true`.

- `Triage/review` takes `accountId` and returns the current version, choices, items, stats,
  gate and groupGate. Each closed UTC day contributes up to 15 randomly sampled conversations
  and up to 5 additional low-confidence practice items. The queue returns at most 20 items,
  newest day first. Cards omit the prediction. Junk, authentication mail, private domains,
  imports and repeats of a recent thread are excluded. Deleted or skipped checks still count
  toward sample size. Accuracy uses only answered random checks over 21 days.
  A category without an enabled choice scores as Other. Confirming Other preserves the
  underlying label. Hidden, enabled categories remain choices.
- `Triage/answer` takes `accountId`, `emailId`, `day`, `revision`, a stable `answerId` and
  `category` (null to skip). Omit `important` or `groupId` for unrated. A null `groupId` means
  no group. Repeat an identical request after a lost response. On `stateMismatch` refresh
  the batch. Choosing a different split corrects the message. Moving a delivered message
  to Newsletters can route it. Confirming a newsletter never replays a forward.
- Personal patterns use matching authenticated senders and digit-normalized subjects from
  at least three independent human-labeled threads. Disagreement blocks the shortcut.
  Split and group candidates compete separately against the original model. Each needs
  30 scored checks over at least three days, six gains and zero losses under the current
  settings. A regression, version change or aging evidence withdraws the override.
  No extra hosted inference is needed. Review rows store labels and identifiers for up
  to 90 days. Normal correction retention applies separately.

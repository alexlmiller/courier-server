# Extension: settings

- Capability: `https://alexmiller.net/jmap/settings`
- Version: 1
- Status: shipped

Small values the clients keep in sync, such as lane definitions and sender overrides. The server
stores them and never interprets them, except where another contract says so.

## Capability object

`{}` in the Session's `capabilities`. In `accountCapabilities`:
`{ "maxObjects": 1000, "maxValueBytes": 65536 }`.

## Type: Setting

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `key` | `String` | no | yes | Required, unique per account, at most 128 characters. Clients namespace keys, for example `courier.lanes` |
| `value` | any JSON | no | no | At most `maxValueBytes` as JSON. `null` when omitted |

## Server keys

Keys starting with `server.` are account configuration the server reads, so they change without a
deploy. Agent writes return `forbidden` except for explicitly granted split edits. Unknown server
keys return `invalidProperties` for the owner and devices.

| Key | Value | Used for |
| --- | --- | --- |
| `server.sendAs` | 1 to 50 distinct lowercase addresses | The addresses the account may send as and that count as "us" for scheduling and triage. The first is the primary. Setting it creates an `Identity` for each new address. Removing an address keeps its `Identity`, but sends from it are refused |
| `server.smtpRoutes` | Object: lowercase From address -> `server:<id>` (a mailbox SMTP server) or a legacy Worker secret name matching `SMTP_[A-Z0-9_]+`, at most 50 | Sends from that address go through the named SMTP relay instead of Email Service. Multiple addresses may share one server. Mailbox SMTP servers store host, port (465 or 587), username, and a `MAIL_SMTP_KEY`-sealed password in `AccountDO`; legacy Worker secrets hold JSON `{ "host", "port": 465 \| 587, "username", "password" }`. A missing, unsealed, or bad relay fails the send definitely. Unset means no routes |
| `server.apnsBundleIds` | Up to 20 reverse-DNS ids | Bundle ids a `PushDevice` may register ([apns](apns.md)). Empty allows any well-formed id |
| `server.calendarAlertMinutes` | Integer 0 to 40320, or `null` | Minutes before the start that an event without a `VALARM` [alerts](calendar.md#event-alerts). `null` for no default alert. 2 until the key exists |
| `server.calendarMuted` | Up to 100 calendar collection paths or slugs | Calendars whose events never alert |
| `server.triageAgents` | Map of active agent key IDs to scopes, e.g. `{"<key UUID>":["splits","train","retriage"]}` | Owner/device only. Replace the map to remove grants. Shared sign-ins have no scopes. See [agent triage](triage.md#agent-triage) |
| `server.hostedProcessing` | Boolean, default `false` | Consent for hosted sorting, previews, embeddings and digest inference. Also requires the deployment’s AI binding and `SEMANTIC_AI_ENABLED`. Revocation stops subsequent calls, including queued work. |
| `server.hybridSpam` | Boolean, default `true` | Enable [local hybrid filtering](spam.md#hybrid-filter) on incoming mail and daily mailbox training. Disabling it leaves sender rules, DMARC, contacts, heuristics and Naive Bayes active. |
| `server.splits` | 0 to 25 split objects (`id`, `name`, `rule`, `kind`, `onlyHere`, `mac`, `iPhone`, optional `enabled`, `description`, `exclude`, `overrides`, `defaultImportance`, `allowActionRequired`, `protectFromRouting`, `rollups`) | Runtime-configurable inbox splits and contextual/rule rollups shared by the server classifier, Courier clients, and `/admin/#mail/sorting` ([triage](triage.md#contextual-splits-and-methods)) |

Omit `server.sendAs` to use the mailbox’s assigned senders. A mailbox can select only
addresses granted to it by a server admin. Omit `server.apnsBundleIds` to use the deployment
default. Destroying a key restores its fallback.

Adding an address on a domain already onboarded to Cloudflare Email Service needs no deploy. A new
domain must first be onboarded (DNS records in infra). The server checks `From` and the envelope sender against `server.sendAs`.

## Methods

Standard `/get`, `/changes` and `/set` (RFC 8620 sections 5.1 to 5.3).

- `/set` create with a `key` that exists returns `alreadyExists`. Changing `key` returns
  `invalidProperties`. Over `maxObjects` returns `overQuota`.
- `/query`: filter by `key` (equality; `null` matches no value). Sort by `created` (default) or
  `updated`. Another filter key is `unsupportedFilter`, another sort property `unsupportedSort`.
- `/queryChanges`: returns `cannotCalculateChanges`.

## Push

`StateChange` includes `Setting`. It never triggers an APNs alert.

## Automatic forwarding

When a queued forward runs, its rule must still match the message and destination. The server
records an attempt for each message, rule and destination before delivery. An ambiguous result
remains `unknown` in `route_delivery`. Mail > Sorting lists the oldest 25 unresolved attempts
with sender, subject, rule ID, destination and time. Check the destination before forwarding
manually. Dismiss hides the warning and keeps the delivery key to prevent automatic retries.
Automatic disposal requires confirmed delivery. An explicit owner move is independent.

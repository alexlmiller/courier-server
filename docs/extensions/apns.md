# Extension: apns

- Capability: `https://alexmiller.net/jmap/apns`
- Version: 1
- Status: shipped.

Registers iPhones and Macs for visible APNs alerts on new mail. Sync invalidation stays on
WebSocket and `/changes`.

## Capability object

Session `capabilities`: `{}`. Account `accountCapabilities`:

| Property | Type | Notes |
| --- | --- | --- |
| `maxDevices` | `UnsignedInt` | 20 |
| `enabled` | `Boolean` | At least one route is configured |
| `direct`, `relay` | `Boolean` | Route configuration, independent of build download links. Requires a real delivery test |
| `encrypted` | `Boolean` | Accepts per-device encrypted delivery |

## Type: PushDevice

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `deviceToken` | `String` | no | yes | Required. Hex, 64–200 characters, stored lowercase. One PushDevice per token in any case (`alreadyExists`). Before each alert, tokens stored in uppercase by an older release are lowercased, and of several PushDevices whose tokens match in any case, the oldest stays and the others are destroyed |
| `bundleId` | `String` | no | yes | Required. Sent as `apns-topic`. Reverse-DNS form, and for direct delivery one of [`server.apnsBundleIds`](settings.md#server-keys) when that list is not empty |
| `environment` | `String` | no | yes | `production` (default) or `sandbox` |
| `route` | `String` | no | no | `direct` or `relay`. Relay requires production and the publisher bundle ID |
| `publicKey` | `String` | no | no | Recipient ID and key for [encrypted delivery](#encrypted-delivery). Set with `route` |
| `name` | `String` | no | no | Display name, up to 200 bytes |
| `alertLevel` | `String` | no | no | `codes`, `important` (default) or `all`. See [Levels](#levels) |
| `eventAlerts` | `Boolean` | no | no | Default `true`. Whether the device gets [event alerts](calendar.md#event-alerts), whatever its `alertLevel` |
| `grantId` | `Id` \| `null` | yes | yes | The OAuth grant (signed-in device, or agent through MCP) that created it; `"owner"` when created with the account token. `null` on a PushDevice the account token created before the `"owner"` marker; treat it as `"owner"` |

Methods: standard `/get`, `/changes`, `/set` and `/query`, as in [settings](settings.md#methods).
Device grants see and edit their own registrations. A fresh grant can replace an encrypted
registration for the same APNs token, app and environment. Retiring the old grant leaves
the replacement intact. Suspending a member ends device access, including after resume.

A client re-registers when APNs gives it a new token and destroys its PushDevice on sign-out. The
server destroys a PushDevice when APNs answers `410` or `BadDeviceToken`, and when its `grantId`
is revoked.

## Encrypted delivery

Use a different P-256 agreement key per installation, login and mailbox. Register a base64
16-byte recipient identifier, a dot and the base64 uncompressed X9.63 public key. On both
routes the server seals the inner JSON payload below, including the registration ID, for
this device. The outer push carries only a generic mutable alert, priority and three standard
base64 fields. `recipient` selects the key. `ephemeral` is the server's fresh 65-byte P-256
public key. Derive 32 bytes from ECDH with HKDF-SHA256, the raw ephemeral key as salt and
UTF-8 `courier-push-v1` as info. `sealed` is AES-256-GCM with the 12-byte nonce prepended
and the 16-byte tag appended. Require a live matching account and device ID after opening.
The notification stays generic if any check fails.

Household servers require an encrypted registration for every mailbox. Open the updated app
to replace an old registration. The direct bundle list applies only to direct delivery.
The relay accepts only the sealed format. It sees the calling server, recipient
identifier, device token, opaque collapse identifier, timing, size and priority. See
[operator setup](../run.md#notification-delivery).

## Grant revocation

A PushDevice whose `grantId` names a grant that no longer exists is destroyed:

- at once, when the grant is revoked through `DELETE /grants/<grantId>` or the admin page;
- otherwise by the 5-minute watchdog cron, which reads the grants from `OAUTH_KV` and destroys
  PushDevices of any other grant once they are 10 minutes old. This covers revocation by the
  OAuth provider (RFC 7009), an expired grant, and PushDevices brought back by a restore from
  before the revocation (`src/mcp/oauth.ts` `reconcileGrants`). Until that run, such a device can
  still get alerts, with the sender, subject, preview, code, link and event details they carry
  ([Payload](#payload)).

Activation of a restored object runs the same check with zero grace before the object goes live
(`AccountDO.reconcileDevices(liveGrantIds, 0)`, grant ids from `liveGrantIds()` in
`src/mcp/oauth.ts`), so a restored registration of a revoked grant never gets an alert.

A PushDevice with `grantId: "owner"` or `null` was made with the account token, belongs to no
grant and is never destroyed this way. Sign-out of such a device destroys it with
`PushDevice/set`.

**Legacy devices:** a PushDevice with no `grantId` property at all was registered before grants
were recorded, so nothing says which grant it belongs to. The first reconcile (cron or
activation) destroys it. Clients see the destroy in `PushDevice/changes` and register again,
which records the grant.

## Alert policy

A message alerts only when it is ingested as non-junk and its single From address passes DMARC
in our trusted Authentication-Results. The first
rule that matches decides (`src/push/policy.ts`):

1. **Quiet override:** the Setting `alerts.senderOverrides` ([settings](settings.md)) maps an
   address or `@domain` to `"alert"` or `"quiet"`, compared case-insensitively; the address wins
   over the domain. `"quiet"`
   silences everything from that sender, codes included.
2. **Code:** subject or preview has a code word (code, verification, sign-in, 2FA, …) and a
   code-like token (4–8 digits, or `ABC-123` style). Kind `code`, time-sensitive.
3. **Sign-in link:** triage found a `loginLink` fact ([sign-in links](triage.md#sign-in-links)).
   Kind `link`, time-sensitive. GitHub notifications and Grafana alerts (From a `grafana.com` or
   `grafana.net` host, or a subject starting `[FIRING:n]` or `[RESOLVED]`) are never `code` or
   `link`.
4. **Alert override:** `"alert"` in the same Setting. Kind `override`.
5. **Contact:** a send to the sender (any case) was accepted
   ([outbound](outbound.md#emailsubmission-properties)), and the message isn't bulk
   (`List-Id`, `List-Unsubscribe`, `Precedence: bulk|list|junk`, or `Auto-Submitted` other than
   `no`). Kind `contact`.
6. **Important:** [triage](triage.md) gave the message `importance: "high"`, bulk or not (a GitHub
   review request). Kind `important`. A `[FIRING:n]` alert is `normal` in triage, so this rule
   doesn't match it.

Everything else gets kind `other`, only while some device is at level `all`, and never for a
quiet sender. A snoozed thread that returns alerts with kind `snooze`
([snooze](snooze.md#server-behavior)). Imports, moves, flags and notes never alert.

## Levels

Each device picks one `alertLevel`; the server sends a device only the kinds its level allows.

| Level | Kinds |
| --- | --- |
| `codes` | `code`, `link` |
| `important` | `code`, `link`, `override`, `contact`, `important`, `snooze`, `invite` ([invitations](calendar.md#event-alerts)) |
| `all` | every kind, including `other` |

## Payload

The server writes the alert text, so it reads the same on the iPhone, the Watch and a Mac with
the app closed. The Notification Service Extension (`mutable-content: 1`) scopes `thread-id` and
`localAccountId` per account, adds the sender's avatar and the local time, and strips content if
alerts were turned off on the device.

```json
{
  "aps": {
    "alert": { "title": "Dana Whitlock", "subtitle": "Q2 roadmap", "body": "Can you confirm by Thursday?\nHere is the latest draft..." },
    "sound": "mail.caf",
    "badge": 7,
    "thread-id": "<threadId>",
    "mutable-content": 1,
    "category": "MAIL",
    "interruption-level": "active"
  },
  "accountId": "<accountId>",
  "emailId": "<emailId>",
  "threadId": "<threadId>",
  "deviceId": "<PushDevice id>",
  "kind": "contact",
  "from": "dana@example.com",
  "fromName": "Dana Whitlock",
  "enriched": "1"
}
```

- `deviceId` is the id of the PushDevice the push was sent to, so the app can tell which of its
  registrations it came from.
- `badge` is the unread count in the Inbox. `from` is the sender's address, lowercased, for the
  app's monogram color; `fromName` the sender's display name, left out when there is none (an
  address is not one).
- `category` is `SIGN_IN_CODE` for kind `code`, `SIGN_IN_LINK` for `link`, `INVITATION` for
  `invite`, else `MAIL`. The app registers its actions (copy the code, open the link, done, mark
  read, RSVP) on those categories.
- `thread-id` is `codes` for kinds `code` and `link`, `calendar` for `invite`, else the thread id.

Text by kind (title / subtitle / body):

| Kind | Title | Subtitle | Body |
| --- | --- | --- | --- |
| `code` with a sure code | The code, spaced (`482 913`) | `<sender> · sign-in code` | Subject |
| `code` without one | Sender | `Sign-in code` | Subject and preview |
| `link` | `Sign in to <sender>`, `Reset your <sender> password` or `Verify your <sender> email` | Link host | Subject |
| `invite` | `<organizer> invited you` | Event title | `Overlaps <title>`, or `You're free` when every event that could overlap was compared; then the place |
| other kinds | Sender | Subject | Why it alerted, then the preview |

- **Why it alerted** is triage's `replyAsk`, cut to 90 characters, else the first sure tracking,
  order or total fact (`Tracking 1Z…`). Without one, or when the subject or preview already says it,
  the body is the preview alone.
- `code` includes the normalized `code`; `link` the cleaned HTTPS `link`.
- `invite` adds `start`, `end` (UTC instants) and `conflicts` for the occurrence the invitation
  is about: the one its `RECURRENCE-ID` names (read in its `TZID`), else the next one not
  cancelled. Title, place and organizer come from that occurrence. `conflicts` is at most 2 events
  or occurrences on the owner's calendars that overlap it, `{ title, start }`, skipping cancelled,
  transparent, declined and zero-length ones and copies of the invitation (`sameMeeting`). A
  `PRIVATE` or `CONFIDENTIAL` one is titled `Busy`. A floating or unresolved time nearby, more
  than 50 candidates of either kind (events that end; open-ended series), calendar bounds older than
  the current index, an invitation longer than 7 days, or a failed expansion withholds `You're
  free`. Occurrences are found by time first and only the chosen one is expanded, so a long series
  from mail costs little. An all-day or floating
  invitation, a named occurrence that can't be found, or an ended series has none of the three;
  the app writes the local day and time. A place is shown with each URL in it (to the next space)
  cut to its host; a place that is only a link is none. A `VTODO` invitation keeps the mail's subject and preview.
- **Size:** a payload over 3,900 bytes (APNs allows 4 KB, less room for `deviceId`) drops
  `guests`, `conflicts` and `location`, then shortens the alert's lines. When it still doesn't fit
  (a long `uid`), it keeps only `accountId` and `kind`, drops `category`, and says `courier` /
  `Something new. Open courier to see it.` `mutable-content` always stays, so the app's extension
  still checks the account.
- **Sound and urgency:** `code` and `link` are `time-sensitive` with `mail.caf`; `invite` is
  `active` with `calendar.caf`; other mail is `active` with `mail.caf`. Kind `other`, and any
  alert but `code`, `link` or `invite` after 3 or more `active` mail alerts were delivered to a
  device in the last 60 s (counted in the Durable Object's memory, so an eviction resets it),
  is `passive` with no `sound`. Every alert keeps its own notification: the collapse id is the
  `emailId`.
- A `passive` alert goes with `apns-priority: 5`, others with 10.
- Delivery is best effort: all devices in parallel, one attempt per device with a 10 s timeout,
  failures are logged, never retried. `ExpiredProviderToken` or `InvalidProviderToken` drops the
  cached provider token, if it is still the one that was rejected, and sends that device's request
  once more with a current one; changing `APNS_KEY`, `APNS_KEY_ID` or `APNS_TEAM_ID` does
  too. Parallel requests on a cold cache share one newly minted provider token.
- An alert whose email was moved to Junk or marked `$junk` after it was queued isn't sent.

## Shared mailboxes

Use `PushDevice/get` and `PushDevice/set` with the shared `accountId` and a device OAuth grant.
The signed-in member's personal account stores each registration, scoped to that grant and
membership. Read-only members can register. Delivery requires `route` and `publicKey`, follows
the device's mail alert level and excludes calendar events. App passwords and agents cannot
register. The server checks current membership before delivery. Revoking a grant removes its
registrations. Removing a member or suspending either account invalidates the registrations
for that membership. The device must register again after access returns.

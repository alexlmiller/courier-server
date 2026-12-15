# Extension: calendar

- Capability: `https://alexmiller.net/jmap/calendar`
- Version: 1
- Status: shipped. Feeds are off until `FEED_URL_KEY` is set. Code: `src/dav/hold.ts`, `src/push/event.ts`,
  `src/dav/dedup.ts`, `src/dav/feed.ts`, `src/jmap/feeds.ts`, `src/dav/free.ts`

Courier extends CalDAV scheduling with subscribed feeds, grouping of copies of one meeting, event
alerts, control over guest messages, free time and search for agents, and [sync rules](#sync-rules)
between calendars. Events themselves stay on CalDAV.

## Capability object

Session `capabilities`: `{}`. Account `accountCapabilities`:

| Property | Type | Notes |
| --- | --- | --- |
| `guestHoldSeconds` | `UnsignedInt` | 10. See [Guest messages](#guest-messages) |
| `eventAlerts` | `Boolean` | The server sends [event alerts](#event-alerts) |
| `feeds` | `Boolean` | Whether `FEED_URL_KEY` is set. When `false`, a [CalendarFeed](#type-calendarfeed) create or `url` update is `forbidden` |
| `feedCreationId` | `Boolean` | Supports matching a pending create to a subscription after a lost reply |
| `maxFeeds` | `UnsignedInt` | 20 |
| `minFeedIntervalMinutes` | `UnsignedInt` | 15 |

## Type: CalendarFeed

| Property | Type | Server-set | Immutable | Notes |
| --- | --- | --- | --- | --- |
| `id` | `Id` | yes | yes | |
| `creationId` | `Id\|null` | no | yes | Optional lowercase `new-<UUID>` unique among active feeds in this account. A duplicate returns `alreadyExists`. Recover the server ID with `CalendarFeed/get` before applying queued edits or removal. |
| `url` | `String` | no | no | Required on create. `https` (a `webcal:` URL is stored as `https:`), at most 2,000 characters. Write-only: `/get` returns `null` |
| `urlHost` | `String` | yes | | Host of `url`, for display |
| `name` | `String` | no | yes | Required, not blank. The collection's first display name. Later changes go through `PROPPATCH` |
| `color` | `String` | no | yes | `#RRGGBB`. The collection's first `calendar-color` |
| `calendarHref` | `String` | yes | yes | Path of the read-only collection the feed fills (`/dav/calendars/<account>/feed-<id>/`) |
| `intervalMinutes` | `UnsignedInt` | no | no | Default 15, `minFeedIntervalMinutes` to 1440 |
| `alerts` | `Boolean` | no | no | Default `false`. Whether its events raise [event alerts](#event-alerts) |
| `lastAttemptAt` | `UTCDate\|null` | yes | | |
| `lastSuccessAt` | `UTCDate\|null` | yes | | A `304` counts |
| `failingSince` | `UTCDate\|null` | yes | | First failure since the last success |
| `lastError` | `String\|null` | yes | | `http-<status>` (`http-0`: no response), `timeout`, `too-large`, `too-many-events`, `unreadable`, `blocked-address`, `too-many-redirects` or `sealed` (the URL can't be opened with this deployment's `FEED_URL_KEY`: set `url` again) |
| `eventCount` | `UnsignedInt` | yes | | Resources stored |

Methods: standard `/get`, `/changes` and `/set`, as in [settings](settings.md#methods).

- Create makes the collection and queues a fetch. An update of `url` or `intervalMinutes` queues
  one. Destroy removes the collection and tombstones its events.
- `/set` from an agent (MCP or agent token) is `forbidden`. Agents can read.
- Over `maxFeeds` is `overQuota`. A URL that fails the [address rules](#fetching) is
  `invalidProperties`.
- `StateChange` includes `CalendarFeed` when a fetch changes `lastError`, `failingSince` or
  `eventCount`, or stores a change, not on every attempt. `lastAttemptAt` and `lastSuccessAt` are
  current whenever the object is read.
- The 50-collection limit counts a feed's collection: past it, create is `overQuota`.

### The collection

An ordinary calendar collection, so every CalDAV client and `list_events` see it.

- `PUT` and `DELETE` in it answer 403, and `current-user-privilege-set` is `read` and
  `write-properties`. `PROPPATCH` of display name, description and `calendar-color` works.
  `DELETE` of the collection is 403: destroy the `CalendarFeed`.
- `put_event`, `delete_event` and `respond_to_event` refuse an event in it and say why.
- Its events never send or apply iTIP, and an invitation that arrives by mail never changes
  them. `VALARM`s in the feed are dropped. Only `VEVENT`s are stored, one resource per `UID`
  with the `VTIMEZONE`s it names.

### Fetching

Job `feed`, one per feed.

- `GET` with `If-None-Match` or `If-Modified-Since` from the last success, `Accept: text/calendar`,
  no cookies or credentials, 20 s timeout.
- **Address rules:** scheme `https`, port 443, no user or password, a DNS name with at least two
  labels whose last is alphabetic (so no IP literal in any form), not `localhost`, `.local`,
  `.internal`, `.lan`, `.home`, `.corp`, `.test`, `.invalid`, `.example`, `.onion`, `.arpa` or
  `.workers.dev`, and not `PRIMARY_DOMAIN` or a name under it. The check is on the name: the
  server doesn't resolve it first, and a Worker's `fetch` can't reach a private network. Redirects are followed
  by hand, at most 3, each checked against the same rules.
- **Caps:** 5 MB decoded, 20,000 components. Over either, nothing is stored and `lastError` says
  which.
- **Diff:** by `UID` against the stored collection. Only real differences are written
  (`DTSTAMP`, `LAST-MODIFIED`, `CREATED`, `PRODID` and property order don't count), each with a
  `CalendarEvent` change. An event the server can't store (over 1 MB, or not valid) is skipped. A `UID` gone from the feed is tombstoned. One fetch is one transaction.
- **Errors:** the stored events stay. The next attempt backs off by doubling from
  `intervalMinutes` to 24 hours, and returns to `intervalMinutes` on success. Validators are kept
  only from the URL itself, never from a redirect target.
- The URL is stored sealed and is never logged. Audit entries name `urlHost`.

## Copies of one meeting

The same meeting can be on several calendars. Every copy stays stored, and nothing is merged.
Two occurrences on **different** calendars are the same meeting when they start at the same
instant and, first match:

1. They have the same `UID`.
2. One is a [sync rule](#sync-rules)'s copy of the other, or both are copies of one event. A copy
   carries `X-COURIER-SYNC-RULE` and `X-COURIER-SYNC-OCC` (the source's `UID|RECURRENCE-ID`, as
   text). Titles don't count, so a `Busy` copy groups with its source.
3. They end at the same instant, neither is cancelled, and their titles are equal after
   lowercasing, collapsing spaces and removing a leading `Re:`, `Fwd:`, `Invitation:` or
   `Updated invitation:`.
4. As 3, but one title contains the other and they share an organizer or attendee address.

The version shown is the original over a sync rule's copy, then the one with more detail (guests,
then notes, place, link), then the first listed.

- **Agents:** `list_events` returns an object once when each of its occurrences in the range is
  a copy of one in another object it keeps, and names every calendar holding it in `calendars`,
  its own first. `allCopies: true` returns each copy. Code: `src/dav/dedup.ts`.
- **Courier** groups on the device by the same rules, since it expands events itself. The server
  adds nothing to CalDAV responses.
- **Alerts:** copies raise one [event alert](#event-alerts). For alerts a copy is an object on
  another calendar with the same `UID`, a sync rule's copy of it or of its source, or a single
  event with the same start, end and title. Of the copies whose calendar alerts, an original beats
  a sync rule's copy, then the one on a calendar the owner writes to, then the lowest object id.

## Event alerts

The server sends an APNs alert before an event starts, with no app running.

- **Which alarm:** each `VALARM` with `ACTION:DISPLAY` or `AUDIO` and a duration trigger, relative
  to the start or, with `RELATED=END`, the end, cut to 28 days. An occurrence with no `VALARM`
  uses [`server.calendarAlertMinutes`](settings.md#server-keys). Incoming invitations store no
  alarms, so they use that default. All-day occurrences don't alert yet: the server has no time
  zone for the owner's day.
- **Skipped:** our `PARTSTAT` is `DECLINED`, the occurrence is `CANCELLED`, or the calendar is in
  [`server.calendarMuted`](settings.md#server-keys) when the alert is due. Planned: a feed
  without `alerts`, and one alert for [copies of one meeting](#copies-of-one-meeting).
- **Timing:** table `event_alert` holds the next alert of each calendar object, and job
  `event-alert` sends it and schedules the one after. The row is replaced whenever the event is
  written, and all are rebuilt when `server.calendarAlertMinutes` changes. A repeating event
  schedules one alert ahead. An event with nothing due in 35 days is looked at again in 30. An
  alert more than 15 minutes late is dropped. Delivery is as for mail: one attempt per device.
- **Devices:** [`PushDevice.eventAlerts`](apns.md#type-pushdevice), separate from `alertLevel`.

Payload, as for mail ([apns](apns.md#payload)). The text needs no CalDAV fetch: the subtitle is
how soon it starts (`in 10 min`, `now`, or `started 40 min ago` or `started 1 hr 30 min ago` for a snoozed alert), from the
occurrence's own details where it overrides the series (matched by its `RECURRENCE-ID`), and the app's extension puts the local time range before
it. The body is the place and the other guests (`Room 4B · with Lee, Dana and 3 more`).

```json
{
  "aps": {
    "alert": { "title": "Design review", "subtitle": "in 2 min", "body": "Room 4B · with Lee and Dana" },
    "sound": "calendar.caf",
    "thread-id": "calendar",
    "mutable-content": 1,
    "category": "EVENT",
    "interruption-level": "time-sensitive"
  },
  "accountId": "<accountId>",
  "eventHref": "<path of the calendar resource>",
  "uid": "<UID>",
  "recurrenceId": "<UTC instant, or null>",
  "start": "<UTC instant>",
  "end": "<UTC instant, when after start>",
  "title": "Design review",
  "location": "Room 4B",
  "guests": ["Lee", "Dana"],
  "guestCount": 2,
  "calendarColor": "#2f6fdf",
  "join": "<meeting link, when found>",
  "deviceId": "<PushDevice id>",
  "kind": "event"
}
```

`guests` are first names (`Park, Lee` is Lee) of the organizer and attendees other than the
owner, leaving out those who declined and rooms or resources, at most 10; `guestCount` counts them
all. `category` is `EVENT` when there is a meeting link, `EVENT_PLACE` when there is a place, else
`EVENT_PLAIN`, so a client without a service extension (the Mac) shows the right buttons.

`apns-collapse-id` names the object and `start`, so a second alarm of the same occurrence
replaces the first. The app registers Join, Snooze and Email guests on `EVENT`, Directions in place
of Join on `EVENT_PLACE`, and neither on `EVENT_PLAIN`.

**Snooze:** `EventAlert/snooze` with `{ accountId, eventHref, start, recurrenceId, minutes }`
(`start` and `recurrenceId` as in the payload, `minutes` 1 to 120) sends that occurrence's alert
again after `minutes`, unless by then it has ended, moved or gone. It returns `{ accountId, at }`.
An unknown `eventHref` or a bad argument is `invalidArguments`.

**Invitations:** mail with a calendar part alerts only after job `imip` has run. One that iMIP
applied as a `REQUEST` alerts with kind `invite` and category `INVITATION` (text in
[apns › Payload](apns.md#payload)),
at levels `important` and `all`, unless the sender is quiet in the
[alert policy](apns.md#alert-policy) or the mail was disposed of automatically. Any other gets
the kind the policy gave it. The app registers Yes, Maybe and No, finds the event from
[`calendarEvent`](#links-between-events-and-mail), and answers with an ordinary `PUT`.

## Guest messages

A request header on a CalDAV `PUT` or `DELETE` of an event with attendees:

| `Schedule-Send` | Effect |
| --- | --- |
| absent, or `now` | Messages are queued in the write |
| `none` | The change is stored and nothing is sent, whether we organize or attend. On an attendee's `DELETE` it equals `Schedule-Reply: F` |
| `hold` | Messages wait until `guestHoldSeconds` (10) pass with no further held write of the event, at most 60 s after the first |

`Schedule-Send` is ours: RFC 6638 defines only `Schedule-Reply`. To send when nothing guests see
changed, use `SCHEDULE-FORCE-SEND` as before.

**Hold:** the first held write of an event records the event as it was. Until the hold ends,
each further write of that event, held or not, replaces the pending messages with those for the
difference between the recorded event and the new one. A write that restores the recorded event
sends nothing, so Undo inside the window never reaches a guest. A write with `now` sends that
difference at once, and `none` drops it. `SEQUENCE` is raised once, from the recorded event. A
held `DELETE` that stands sends the `CANCEL` or declining `REPLY` when the hold ends, and an event
created and deleted inside one hold is never announced. A `PUT` with `SCHEDULE-FORCE-SEND` is not
held. After a restore, held differences become `itip_message` rows in state `held`.

Holds are keyed by `UID` (table `itip_hold`, job `itip-hold`).

`put_event` and `delete_event` take `notify` (default `true`). `false` sends `Schedule-Send: none`.

## Links between events and mail

- **Email to event:** the Email property
  [`calendarEvent`](facts.md#email-properties).
- **Event to email:** an iCalendar `LINK` property
  ([RFC 9253](https://www.rfc-editor.org/rfc/rfc9253)) with `LINKREL=related`, `VALUE=URI` and a
  `mid:` URI ([RFC 2392](https://www.rfc-editor.org/rfc/rfc2392)) of the message. The server adds
  it when iMIP creates an event and keeps it through updates, a client adds it for an event made
  from an email, and the server removes every `mid:` `LINK` from outgoing iTIP and from incoming
  iTIP before applying it.
- **Resolving a link:** `Email/query` with `filter: { "header": ["Message-ID", "<id>"] }`, an
  exact match with or without angle brackets. Any other `header` filter is `unsupportedFilter`.
- **Agents:** `get_event` returns `emailIds`, and `get_thread` returns `calendarEvent` on each
  Email.

## Sync rules

Code: `src/dav/sync-rules.ts`,
`src/jmap/calendar-sync.ts`. None of these types has `/changes` or a state string: fetch again.

### Type: CalendarSyncRule

Copies the busy time of calendar `sourceId` onto calendar `destId`, one event per occurrence.

| Property | Type | Notes |
| --- | --- | --- |
| `id` | `Id` | Server-set |
| `sourceId`, `destId` | `Id` | Calendar collection ids (`CalendarAccount/get` `calendars`). Immutable. `destId` must be writable: not a feed, not a `read-only` mirror |
| `showAs` | `String` | `busy` (title "Busy"), `label` (title `label`), `private` (title, place, notes and link, marked private), `full` (the same, not private). Default `busy`. A `PRIVATE` or `CONFIDENTIAL` source is always copied as `busy` |
| `label` | `String` | At most 80 characters. Required for `showAs: "label"` |
| `color` | `String\|null` | Google event color id `"1"` to `"11"`, or `null` for the calendar's own |
| `noReply` | `String` | An invitation the owner hasn't answered: `busy` (default), `free` (copied as free) or `skip` |
| `allDay` | `String` | `skip`, `busy` (default: only all-day events that are busy) or `all` |
| `hours` | `Object\|null` | `{ days, from, to, timeZone }`: copy only timed occurrences that start on `days` (0 = Sunday) between minute `from` and minute `to` of the day in IANA zone `timeZone`. `null` (default) copies all |
| `weeks` | `UnsignedInt` | How far ahead: 4, 8, 12 (default) or 26 |
| `state` | `String` | `on` or `paused`. A paused rule keeps its copies and writes nothing |
| `copies` | `UnsignedInt` | Server-set. Copies on the destination now |
| `pending` | `Boolean` | Server-set. A run is queued |
| `lastCheckAt`, `lastChangeAt` | `UTCDate\|null` | Server-set |
| `lastError` | `String\|null` | Server-set. Over the copy limit, or series too long to expand |
| `log` | `Object[]` | Server-set. The last 20 `{ at, text }` lines |
| `sourceName`, `destName` | `String` | Server-set |

Never copied: a copy made by any rule, an event the destination already holds under the same
`UID`, a cancelled event, one the owner declined, a free event (unless `showAs` is `full`), Google
working locations and birthdays, and an event with `#nosync` in its title or notes.

- `CalendarSyncRule/get`: `{ accountId, list }`, every rule.
- `CalendarSyncRule/set`:
  - `create`: the settings above plus `bothWays: true` to also create the rule back, returned
    under the creation id with `-back` appended. One rule per ordered pair.
  - `update`: any setting, `state`, or `check: true` to run the rule now.
  - `destroy`: removes the rule and the copies that haven't ended. With the top-level argument
    `keepCopies: true` the copies stay as ordinary events.
  - An agent may only update `state` and `check`. Anything else is `forbidden`.
- `CalendarSyncRule/preview` (`sourceId`, `destId` and settings): what the rule would copy, with
  nothing written. `{ total, copies, skippedTotal, skipped, incomplete }`: the first 50 `copies`
  (`start`, `end`, `allDay`, `title`, `sourceTitle`, `free`) and the first 50 `skipped` (`start`,
  `title`, `reason`: `cancelled`, `type`, `nosync`, `declined`, `on-destination`, `all-day`,
  `free`, `no-reply`, `hours`).

Behavior:

- A rule runs 3 seconds after an event on either calendar changes, and daily at 09:00 UTC. Each
  run compares the whole window: from the start of yesterday (UTC) to `weeks` ahead.
- A copy has `UID` `cs` + 40 hex digits and the properties `X-COURIER-SYNC-RULE` (the rule id)
  and `X-COURIER-SYNC-OCC` (source `UID` and `RECURRENCE-ID`). It has no guests and no alarm. On a
  Google mirror the `UID` is the Google event id and the two properties travel as
  `extendedProperties.private` `courierRule` and `courierOcc`.
- A copy changed on the destination is written again at the next run. A copy deleted there stays
  deleted until its source occurrence changes time. A copy that has ended is left as it is.
- Limits: 2,000 copies per rule (`lastError` names the overflow, later occurrences are left out)
  and 150 writes per run, the rest following a minute later.
- Deleting a calendar deletes the rules that use it. Copies those rules made on other calendars
  stay.

### Type: CalendarAccount

A [Google account](../google.md) connected on the admin page.

| Property | Type | Notes |
| --- | --- | --- |
| `id` | `Id` | |
| `email` | `String` | |
| `state` | `String` | `ok`, or `reconnect` after Google refuses the account's token |
| `lastError` | `String\|null` | |
| `lastOkAt`, `createdAt` | `UTCDate\|null` | |
| `calendars` | `UnsignedInt` | Mirrors that use it |

- `CalendarAccount/get`: `{ accountId, list, calendars }`. `calendars` lists every calendar
  collection: `id`, `slug`, `name`, `color`, `kind` (`server`, `google`, `feed`), `accountId`,
  `googleCalendarId`, `mode`, `writable`, `lastSyncAt`, `lastError`.
- `CalendarAccount/set`: `destroy` only, refused (`forbidden`) while a mirror uses the account and
  for agents. `create` is `forbidden`: the token never passes through JMAP.

### Google mirrors

`GoogleCalendarSync/get` and `/set` link a Google calendar to a collection. `create` takes
`googleCalendarId`, `mode`, and optionally `accountId` (a `CalendarAccount`; omitted means secret
`GOOGLE_CALENDAR_OAUTH`), `calendarSlug`, `name`, `color`, `intervalMinutes` (1 to 1440, default
5). `update` takes `resync: true` or `fullResync: true`. `destroy` unlinks and keeps the events.
Agents are refused. Use the ID from Google’s calendar list or `primary` with an explicit
`accountId`. Each account gets its own default collection for `primary`.

| `mode` | Reads Google | Writes local changes to Google |
| --- | --- | --- |
| `import-only` | Once, the whole calendar | No |
| `read-only` | Every `intervalMinutes` | No |
| `two-way` | Every `intervalMinutes` | Yes, with `sendUpdates=none` |

Read-only mirrors reject CalDAV edits and ignore emailed updates to mirrored events.
Change events in Google. After a two-way push exhausts its retries, a full sync checks
Google again. Displaced edits are available as conflicts.

A Google calendar is linked to at most one collection. Relinking or changing modes invalidates
pending writes for the previous link. Existing local events stay in their collection. A complete
replacement listing retires absent synchronized events in batches, preserving local edits.
Updates use the stored Google ETag and never recreate a missing remote event. Moved occurrences
are written separately by original start time before the local revision is acknowledged.
Floating CalDAV times use the linked calendar’s time zone from Google’s last sync. If the
zone is unknown, the push waits for a retry. Send UTC or an explicit `TZID` to avoid ambiguity.
A concurrent Google edit wins over a local edit or deletion. Calendar > Calendars lists conflicts.
If a calendar token is missing after restore, reconnect the same Google account to resume
pending edits. Relinking a different account does not transfer pending writes.
Download the local edit as an ICS file before dismissing the record if you need to recover it.
A rejected deletion restores the Google event. Dismissal removes the recovery record only.

## Settings

Server-read keys: [`server.calendarAlertMinutes` and
`server.calendarMuted`](settings.md#server-keys). Everything else courier's calendar syncs (default calendar and
event length, working hours, week start, second time zone, saved video link, lengths by word,
calendar order) is plain `courier.calendar.*` Settings the server doesn't read.

## Agents

MCP tools, read-only, code in `src/dav/free.ts`:

- `find_free_time` (`start`, `end`, `minMinutes` 5 to 1440, default 30): busy blocks and gaps of
  at least `minMinutes` in a range of at most 62 days, in UTC, across every calendar, feeds
  included, one block per [meeting](#copies-of-one-meeting). Not busy: `STATUS:CANCELLED`,
  `TRANSP:TRANSPARENT`, all-day events, and events where the owner's `PARTSTAT` is `DECLINED`.
  Working hours aren't applied.
- `search_events` (`query`, optional `start` and `end`, `limit` 1 to 100, default 25): stored
  events whose title, place, notes or guests contain every word of `query`, ignoring case, newest
  start first. A recurring event is one result. It looks at 20,000 events at most.

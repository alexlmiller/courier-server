# Extension: tracking

- Capability: `https://alexmiller.net/jmap/tracking`
- Version: 1
- Status: optional. Code: `src/tracking.ts`

## Capability object

Advertised only when `TRACKING_HMAC_KEY` is set. Account `accountCapabilities`:
`{ "retentionDays": 180 }`. The properties below exist only in a request whose `using` has the
capability: without it, `EmailSubmission/get` omits them and a `track` on create is
`invalidProperties`. With the capability but tracking off, `track: true` is accepted and ignored.

## EmailSubmission properties

| Property | Type | Notes |
| --- | --- | --- |
| `track` | `Boolean` | Set on create, default `false`. An update to `false`, alone in its patch, stops recording: the token is dropped, a message not yet released goes out without the image, stored events stay until they expire and `trackingState` keeps its value. Any other update of `track` is `invalidProperties`. Stays `false` when the Email has no `text/html` body part or tracking is off. A non-boolean is `invalidProperties`. Also `false` when no `To` or `Cc` address is an envelope recipient (a Bcc-only send): that message goes out with no `To` and no image |
| `trackingState` | `String` | Server-set: `notTracked`, `noSignal`, `possibleOpen`, `automaticLoad` |

`trackingState` is `possibleOpen` once any `client` or `proxy` event exists, `automaticLoad` when
only `apple-privacy` or `scanner` events exist, and `noSignal` before any event.

## Type: TrackingEvent

| Property | Type | Notes |
| --- | --- | --- |
| `id` | `Id` | |
| `submissionId` | `Id` | |
| `at` | `UTCDate` | |
| `source` | `String` | `client`, `proxy` (Gmail and similar caching proxies), `apple-privacy`, `scanner` (fetched within 30 s of release, or a known scanner network) |
| `device` | `String\|null` | `phone`, `tablet` or `desktop`, from the user agent of a `client` event. `null` when the user agent names none and for every other `source`, since a proxy hides the reader's device. The user agent isn't stored |

**Classification**, first match wins. Release is when Email Service accepted the message. ASNs
checked 2026-12-06 on [bgp.he.net](https://bgp.he.net/):

1. `apple-privacy`: ASN 714 or 6185 (Apple).
2. `scanner`: within 30 s of release, or ASN 22843, 26211 (Proofpoint), 30031, 42427 (Mimecast).
3. `proxy`: user agent `GoogleImageProxy`, `ggpht.com` or `YahooMailProxy`, or ASN 8075
   (Microsoft, Outlook.com's image proxy).
4. `client`: anything else.

Methods: `/get`, `/changes`, `/query` (filter `submissionId`, `after`; sort `at`, and any other comparator is `unsupportedSort`; at most 1,000
ids per call, `total` only with `calculateTotal`). Read-only:
`/set` doesn't exist. `StateChange` includes `TrackingEvent` and the `EmailSubmission` whose
`trackingState` changed.

## Image

This endpoint requires a separate public image host (`t.<PRIMARY_DOMAIN>`) outside Cloudflare Access.
In household mode, each mailbox derives its own tracking key from `INSTALL_KEY` and
`TRACKING_HMAC_KEY` and emits `/o/<accountId>/<token>.<expiry>.<tag>.gif` (signing
`<accountId>.<token>.<expiry>`). Single-account installations (and pre-household owner links) use
`/o/<token>.<expiry>.<tag>.gif`.

`https://t.example.org/o/<token>.<expiry>.<tag>.gif` (or `/o/<accountId>/<token>.<expiry>.<tag>.gif`): `GET` and `HEAD` always get `200`, a
43-byte GIF (no body for `HEAD`), `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`,
whether or not the token is known or still recording; other methods get `405`. `<token>` is 128
random bits, `<expiry>` is the last recording day (days since the epoch, base 36, 180 days after
the send), and `<tag>` is the first 128 bits of HMAC-SHA256(`TRACKING_HMAC_KEY`,
`<token>.<expiry>`), base64url. Only a `GET` with a good tag before its expiry reaches the
AccountDO, and each edge location forwards at most one event per token per minute (Cache API).
The AccountDO also drops an event that arrives within 60 s of an earlier event for the same
submission, unless it changes `trackingState`, so simultaneous hits from several edge locations
store one event.

Workers invocation logs are off (`observability.logs.invocation_logs: false` in `wrangler.jsonc`),
so no request URL, and no image URL, is logged; the code never logs one either. `TrackingEvent` is
the only record of a fetch.

The image goes before the last `</body>` outside comments, raw-text elements (`script`, `style`
and the like) and tags (so not inside an attribute value), or at the end when there is none.
The edge writes its cooldown entry before forwarding the event.

## Limits

- A token records at most 50 events and stops recording 180 days after release. Events are
  deleted 180 days after they were recorded, by the daily `gc` job (tombstoned).
- The image is injected into the outgoing `html` only. The stored snapshot and the Sent copy
  never contain it.
- `StateChange` for `TrackingEvent` and `EmailSubmission` is sent only when `trackingState`
  changes, and then names both types. Events that leave it unchanged are stored and appear in `/changes`, but don't push.

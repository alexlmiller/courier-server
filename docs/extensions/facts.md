# Extension: facts

- Capability: `https://alexmiller.net/jmap/facts`
- Version: 1
- Status: shipped

Server-derived facts about an Email that standard JMAP doesn't carry. Header facts (`List-Id`,
`List-Unsubscribe`, `Precedence`, …) use the standard `header:{name}:as{Form}` properties of
[RFC 8621 section 4.1.3](https://www.rfc-editor.org/rfc/rfc8621#section-4.1.3).

## Capability object

Session `capabilities`: `{}`. Account `accountCapabilities`:

| Property | Type | Notes |
| --- | --- | --- |
| `maxSearchTextBytes` | `UnsignedInt` | Body text indexed per message (65536). Text past it isn't searchable on the server |

## Email properties

Read-only, returned by `Email/get` when listed in `properties`.

| Property | Type | Notes |
| --- | --- | --- |
| `authResult` | `AuthResult\|null` | From the first (topmost) `Authentication-Results` field only: when Cloudflare wrote it (`mx.cloudflare.net`) and the Email arrived through Email Routing, or when Gmail's receiving server wrote it (authserv-id exactly `mx.google.com`, and the nearest `Received` field above it is Gmail's MX hop, `by mx.google.com with` ESMTP/SMTP) and the owner imported the Email with `Email/import`. A lower or repeated field is never read. Null otherwise: for mail made by `Email/set`, by an agent's or device's `Email/import`, and for an owner import whose first field is another server's or has no Gmail MX hop above it (POP-fetched or Gmail-imported mail, the owner's own sends). Fields `spf`, `dkim`, `dmarc`, `dmarcPolicy`: lowercased result words, or null. `headerFrom`: the lowercased domain the DMARC result is for, or null. `authserv`: `mx.cloudflare.net`, or `mx.google.com (import)` |
| `duplicateOf` | `Id\|null` | The first Email of its duplicate group, or null. Set at delivery, never changes |
| `calendarEvent` | `Object\|null` | What iMIP did with the Email's calendar part: `{ uid, method, applied, detail, calendar, name }`. Null without a calendar part, and until job `imip` has run (the Email then changes). `detail` says what was done or why not. `calendar` and `name` are the slug and resource name of the stored event with that `UID`, or null when there is none. `uid` and `method` are null for a message refused before it was read |

**Duplicate groups** require the same
envelope from and to, same content hash with `Received`, `Authentication-Results`, `ARC-*`,
`X-*`, `Delivered-To` and `Return-Path` removed, and the same Message-ID (or both without one),
within 72 hours (24 without a Message-ID) of the group's first Email. Every copy is stored and
visible. A copy with `duplicateOf` set doesn't alert and doesn't return a snoozed thread. Clients
collapse it under the first Email.

## SearchSnippet/get

Standard [RFC 8621 section 5](https://www.rfc-editor.org/rfc/rfc8621#section-5). The search
index is contentless, so `subject` and `preview` highlight the filter's `text`, `subject` and
`body` terms (prefix matches, `<mark>`, HTML-escaped) in the subject and the stored preview only.
Each is null when no term occurs in it.

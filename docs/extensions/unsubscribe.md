# One-click unsubscribe

`https://alexmiller.net/jmap/unsubscribe`
on the session and mail account.

## Email/unsubscribe

An owner or device sends `{ accountId, emailId }` only in response to the user's explicit
Unsubscribe action. An agent gets `forbidden`. The reply echoes both IDs with a `status`.

| Status | Meaning |
| --- | --- |
| `accepted` | The endpoint returned 2xx or the message already has the success keyword. |
| `manual` | Ordinary List-Unsubscribe with no POST header. Offer the sender's web page or mail draft. |
| `unavailable` | The server could not establish a safe one-click destination. |
| `rejected` | The server received a non-2xx result, including redirects. |
| `unknown` | An attempt is underway or its outcome is uncertain. |

Only `manual` permits opening a header URL in a browser. After any other non-success,
offer a distinct link explicitly labelled Unsubscribe in the message or a mail draft.
Never retry a POST automatically.

The first trusted [authentication result](facts.md) must identify a unique passing DKIM
signature covering both list headers. Each must occur once in a complete header block.
The target must be a single public HTTPS URL allowed by the [feed address rules](calendar.md#fetching).
The POST sends only `List-Unsubscribe=One-Click` as form data, with a ten-second timeout,
no cookies, no credentials and no redirects. The server discards the response body.

Before dispatch the server records the Email keyword `courier-unsubscribe-attempted`.
On 2xx it replaces that keyword with `courier-unsubscribed`. Clients preserve these keywords
when updating other flags. This is per message. A successful response records acceptance.
The sender controls when delivery stops.

# Courier

Run email, calendars and contacts on your own Cloudflare account. Each person gets
a mailbox. Share an inbox with your family or give an [agent](docs/run.md#mcp)
access to yours.

<p>
  <a href="docs/screenshots/mac.png"><img src="docs/screenshots/mac.png" width="28%" alt="Mac inbox with custom splits"></a>
  <a href="docs/screenshots/iphone.png"><img src="docs/screenshots/iphone.png" width="12%" alt="iPhone inbox with Important and Other"></a>
  <a href="docs/screenshots/webmail.png"><img src="docs/screenshots/webmail.png" width="28%" alt="Reading a conversation in webmail"></a>
  <a href="docs/screenshots/admin.png"><img src="docs/screenshots/admin.png" width="26%" alt="Managing accounts in server admin"></a>
</p>

## Getting started

[Download the beta](https://github.com/alexlmiller/courier-server/releases/tag/v1.0.0-beta.2).
Open the extracted folder in Codex or Claude Code and paste this prompt.

```text
Set up Courier in my Cloudflare account. Follow AGENTS.md and docs/install.md.
Start behind Access on a spare domain. Ask who needs a mailbox, what we’ll share
and which apps, Google connections and agents we’ll use. Plan for any device IDs,
other clients, delivery and sending we’ll need later. Show me the plan, cost and
recovery steps before making changes. Leave live delivery and sending off until
I approve each. Help me sign in, save a draft in webmail and reopen it.
```

[Install steps](docs/install.md) · [Try webmail](docs/run.md#webmail) · [Mac and iPhone source](https://github.com/alexlmiller/courier-apps)

Use a spare zone with Workers Paid, R2, Queues and an independent login.
Keep keys and tokens out of chat.

## After sign-in

- **Server** · [Add people and sync Access](docs/run.md#accounts-and-access).
  [Create a shared inbox](docs/run.md#shared-inboxes) and choose who can reply.
- **My account → Apps** · [Connect a Mac or iPhone](docs/run.md#clients).
  [Other clients](docs/run.md#other-clients) can use JMAP, CalDAV and CardDAV.
- **Google** · [Set up a project](docs/google.md) once. Each person links their own
  accounts. Takeout works without a project.

## Features

- Start with **Important** and **Other**. Turn on Marketing or Commerce, or
  [make your own splits and rollups](docs/extensions/triage.md#contextual-splits-and-methods).
  Commerce groups shipping updates. Sorting and [junk filtering](docs/extensions/spam.md#ingest)
  work locally before any training.
- A shared inbox like `family@example.org` gets one split beside your own. Drafts,
  notes and @mentions sync live in the Mac and iPhone apps. Read status, stars and dismissals stay personal.
- Members with Send access can [let their own agents reply](docs/run.md#shared-inbox-agents).
  Recipients see one address. [Activity](docs/extensions/activity.md) shows who sent each reply.

<details>
<summary>More in the Mac and iPhone apps</summary>

- Copy a verification code or open a sign-in link from a notification.
- Copy a meeting link or press ⌘J on Mac to join your next call.
- Add a calendar event by typing `Coffee with Priya thu 3pm 45m at Sightglass`.
- See when you’re free if someone suggests “Friday morning” in an email.
- Bring a thread back if nobody replies.

</details>

<details>
<summary>How the server works</summary>

Each mailbox has a SQLite-backed Durable Object. R2 stores messages, attachments
and backups. Aliases deliver to one mailbox. Grant sending from each alias separately.

Cloudflare Email Routing delivers mail to a Worker. It saves the message and
records a receipt before accepting it. Processing happens through Cloudflare Queues.

Courier records each attempt before calling Cloudflare Email Sending. If the
result is unclear, Courier flags it for review to avoid sending a duplicate.

</details>

## Security and privacy

Cloudflare Access protects admin and webmail. Sensitive changes require a passkey.
The server can read your mail. [Hosted AI processing](docs/extensions/settings.md#server-keys)
is off by default. Agents need [separate permission](docs/run.md#shared-inbox-agents)
to read internal notes.

[Running Courier](docs/run.md) · [Upgrades](docs/upgrade.md) · [Development](docs/development.md)

[AGPL-3.0-only](LICENSE) · [Attribution](THIRD_PARTY.md)

# Courier

Courier is a self-hosted email, calendar and contacts server that runs in your own
Cloudflare account. It includes native Mac and iPhone apps and webmail.

**Internal alpha** · [Download and set up with an agent](#getting-started)

<p align="center">
  <a href="docs/screenshots/mac.png"><img src="docs/screenshots/mac.png" width="37%" alt="Mac inbox with custom splits"></a>
  <a href="docs/screenshots/iphone.png"><img src="docs/screenshots/iphone.png" width="16%" alt="iPhone inbox with Important and Other"></a>
</p>
<p align="center">
  <a href="docs/screenshots/webmail.png"><img src="docs/screenshots/webmail.png" width="37%" alt="Reading a conversation in webmail"></a>
  <a href="docs/screenshots/admin.png"><img src="docs/screenshots/admin.png" width="34%" alt="Managing accounts in server admin"></a>
</p>

## Try it with an agent

```text
Read AGENTS.md in https://github.com/alexlmiller/courier-server first.
Start the local Worker and check /healthz. Run the synthetic cold-start sorting test without connecting any accounts or deploying.
```

## Features

- **Inbox splits.** Start with Important and Other. Enable Marketing and Commerce,
  or [create your own splits](docs/extensions/triage.md#contextual-splits-and-methods)
  and group related messages like shipping updates.
- **Sorting and spam filtering.** Use [rules](docs/run.md#sorting) for mail you always want in a
  specific split. Courier learns from your contacts, correspondence and corrections. [Spam filtering](docs/extensions/spam.md#hybrid-filter)
  runs on your server. Hosted AI is optional.
- **Mail.** Use familiar Gmail search operators and keyboard shortcuts, work offline
  in the native apps, snooze conversations and get reminders if nobody replies.
  Webmail supports scheduled sending.
- **Calendar.** Manage multiple calendars, check availability from an email,
  add events in plain English and join meetings from the app.
- **Shared inboxes.** Share an address like `family@example.org`, collaborate on
  drafts, leave internal notes and @mention each other. Read status, stars and
  dismissals stay personal. [Activity](docs/extensions/activity.md) shows who replied.
- **Multiple addresses.** Receive mail at aliases on your domain and choose which
  addresses each person can send from.
- **Agent access.** Courier’s [MCP server](docs/run.md#mcp) lets agents work with
  mail, calendars and settings. For a [shared inbox](docs/run.md#shared-inbox-agents),
  choose whether an agent can read, draft or send.

## Using Courier with Gmail

You can use Courier alongside Gmail while deciding whether to switch.
In **My account → Google connections**, choose how to bring over your mail.

- **Sync Gmail** copies existing messages and follows new mail and label changes.
- **Import once** copies your mailbox and disconnects when finished.
- **Google Takeout** lets you import an extracted MBOX file without setting up
  a Google Cloud project. Use a connection instead for non-English system labels.

Imports preserve messages, attachments, dates, sent mail, drafts, stars and read
status. Custom labels become flat folders. A connected Gmail account can also
help Courier recognize spam and people you’ve emailed before.

Gmail access is read-only. Changes in Courier stay in Courier. Disconnecting keeps
your imported mail. Your `@gmail.com` address stays with Google.

For **Google Calendar**, you can import each calendar once, follow it read-only
or allow edits for two-way sync.

[Google setup, import limits and verification](docs/google.md)

## Getting started

Before asking your agent to set up Courier, decide which domain to use, who needs
a mailbox, which addresses to share and which Google accounts and calendars to
connect. You can leave existing mail delivery unchanged while testing.

[Download the alpha](https://github.com/alexlmiller/courier-server/releases/download/v1.0.0-beta.4/courier-server-v1.0.0-beta.4.zip).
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

## More in the Mac and iPhone apps

- Copy a verification code or open a sign-in link from a notification.
- Copy a meeting link or press ⌘J on Mac to join your next call.
- Add an event by typing `Coffee with Priya thu 3pm 45m at Sightglass`.
- See when you’re free if someone suggests “Friday morning” in an email.
- Use **Remind Me If No Reply** to bring a thread back if nobody responds.

## How the server works

Each mailbox has a SQLite-backed Durable Object. R2 stores messages, attachments
and backups. Aliases deliver to one mailbox. Grant sending from each alias separately.

Cloudflare Email Routing delivers mail to a Worker. It saves the message and
records a receipt before accepting it. Processing happens through Cloudflare Queues.

Courier records each attempt before calling Cloudflare Email Sending. If the
result is unclear, Courier flags it for review to avoid sending a duplicate.

## Security and privacy

Cloudflare Access protects admin and webmail. Sensitive changes require a passkey.
The server can read your mail. [Hosted AI processing](docs/extensions/settings.md#server-keys)
is off by default. Agents need [separate permission](docs/run.md#shared-inbox-agents)
to read internal notes.

[Running Courier](docs/run.md) · [Upgrades](docs/upgrade.md) · [Development](docs/development.md)

[AGPL-3.0-only](LICENSE) · [Attribution](THIRD_PARTY.md)

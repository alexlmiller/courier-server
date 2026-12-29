# Courier

Run email, calendars and contacts in your own Cloudflare account. Use webmail or
the [Mac and iPhone apps](https://github.com/alexlmiller/courier-apps).
You can share an inbox and drafts while keeping your own read status and stars.

**Internal alpha** · [Setup](#getting-started)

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
Read AGENTS.md in https://github.com/alexlmiller/courier-server.
Start the local Worker, check /healthz and stop it. Run the synthetic sorting test.
Show me how it sorts one message before training. Skip real accounts and deployment.
```

## Getting started

[Download the alpha](https://github.com/alexlmiller/courier-server/releases/download/v1.0.0-beta.4/courier-server-v1.0.0-beta.4.zip)
and follow the [installation guide](docs/install.md). Use a spare zone with Workers Paid,
R2, Queues and an independent login. Keep keys and tokens out of chat.
[Save and reopen a draft](docs/run.md#webmail) before changing mail delivery or enabling sending.

## Using Courier with Gmail

[Import Gmail once or keep a read-only copy in sync](docs/google.md#import-and-reconcile-mail).
Disconnecting keeps the imported mail. Google Takeout works without a Google Cloud project.
[Google Calendar](docs/google.md#calendar-and-recovery) also supports two-way sync.

## After sign-in

- [Add people](docs/run.md#accounts-and-access), [share an inbox](docs/run.md#shared-inboxes) or [connect a client](docs/run.md#clients).
- [Set sorting rules](docs/run.md#sorting), [create inbox splits](docs/extensions/triage.md#contextual-splits-and-methods) or [review spam filtering](docs/extensions/spam.md#hybrid-filter).
- [Choose what agents can read, draft or send](docs/run.md#shared-inbox-agents).

## Security and privacy

Cloudflare Access protects admin and webmail. Sensitive changes require a passkey.
The server can read your mail. [Hosted AI processing](docs/extensions/settings.md#server-keys)
is off by default. Agents need [separate permission](docs/run.md#shared-inbox-agents)
to read internal notes.

[Running Courier](docs/run.md) · [Upgrades](docs/upgrade.md) · [Development](docs/development.md)

[AGPL-3.0-only](LICENSE) · [Attribution](THIRD_PARTY.md)

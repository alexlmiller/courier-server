# Running Courier

## Accounts and Access

1. In **Server → Accounts**, add a member with a unique ID, mailbox address and
   Access login. The login can be an external address. Shared inboxes have no login.
2. In **Server → Cloudflare Access**, compare logins. Review the additions and
   removals, then confirm with a passkey. Have the member sign in at `/admin/`.
3. Use **Make admin** or **Remove admin** to change another member’s role.
   Admins manage accounts, routing, credentials and recovery. The installation
   owner stays an admin. Removing admin rights also revokes that person’s server agent grants.

Sync copies active personal logins to the installer’s [Access policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/).
It removes unmatched invitations. Create those accounts first to keep them.
It never creates mailboxes or grants admin rights. Keep custom policies in Cloudflare.

In **Server → Integrations → Set up a Cloudflare token**, open the template and add
the listed [individual policies](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/).
For **Sign out all agents**, also grant Admin on the individual MCP Access application.
Save the token there and choose **Check logins → Compare logins**. This checks read access.
The token’s expiry does not revoke enrolled devices or agent keys. Revoke those separately.

Without a provisioning token, edit the members policy in Cloudflare.
Avoid concurrent edits. If a write is unconfirmed, compare again before retrying.

**Suspend** stops delivery and Courier access, revokes devices, app passwords and agent
keys, and resets admins to members. Resume requires reconnecting devices. The watchdog
retries Cloudflare token deletion if the provisioning token is missing or expired.
Sync again to update the members policy. Existing browser sessions and WARP stay separate.

For inbound mail, [route each personal address, shared address and alias](https://developers.cloudflare.com/email-service/get-started/route-emails/)
to this Worker. The installer’s optional `--route` covers only the initial address.

## Webmail

1. In `/admin/`, choose **My account → Security → Sign-ins → Add passkey**.
   Access controls first enrollment. Require MFA at your identity provider.
   Use an existing passkey to add another or remove one. Keep a spare.
2. Choose **Open mail** or visit `/webmail/`. Select **Sign in with a passkey**,
   check the account and choose **Allow with passkey**.
3. **Compose** a message with the subject `Beta check`. Leave the recipient blank.
   Choose **Save draft**. Open **Drafts** from the account menu and reopen it.

This works before you change MX, enable sending, connect Google or enroll a device.
The tab keeps its session in memory. Sign in again after a reload.
Choose **Vellum** or **Clean** at sign-in or search for `theme` in **Commands**.

<details>
<summary>Check a shared draft with someone else</summary>

[Create a shared inbox](#shared-inboxes) with **Organize** for both people.
Select its tab, check **From** and save a draft. Have the other person open that
tab and **Drafts**, edit the same draft and save. Use **Refresh** to see the edit.
Check **Shared inbox activity** in the account menu. Webmail checks for changes
every 45 seconds while visible.

</details>

## Sorting

Open **Mail → Sorting** in your account and choose a split. Use **Always include** for
mail that belongs there and **Never include** for exceptions. If two splits claim the
same message, the first enabled one wins. Important still takes priority.

Rules work with hosted sorting off. Preview before saving. Use **Re-sort Inbox** to
apply changes to existing mail. [How rules work](extensions/triage.md#sorting-rules)

## Google

[Google setup and linking](google.md) covers the server’s Web client, each person’s
Gmail and Calendar connections, and Takeout imports.

## Shared inboxes

In **Server → Shared inboxes**, choose **Create shared inbox**. Pick a role for
each person, including yourself if you want access. **Add new member** creates a
personal mailbox too. Review the address, logins and roles together, then
[sync new logins](#accounts-and-access) separately.

Each role includes the one above it.

| Role | What it adds |
| --- | --- |
| Read | Read messages and internal notes. Mark read, star or dismiss for yourself. |
| Organize | Post internal notes, mention members, create drafts and manage shared mail and folders. |
| Send | Send from the shared address when outgoing mail is enabled. |

Each shared inbox appears as one split alongside your personal mail. To rename,
hide or add splits on Mac or iPhone, open **Settings → Splits → Shared inboxes**.
The native apps sync live while open. Check **From** before sending.

Dismissing moves mail to your Archive. A mention returns it to your Inbox. New mail
returns the thread to everyone. Internal notes are visible to all members and
[agents with note access](#shared-inbox-agents). They stay out of replies.
Check [Shared activity](extensions/activity.md) for draft edits and sends. Use
**Show folder changes** for folder history.

## Clients

[Build Courier for Mac or iPhone](https://github.com/alexlmiller/courier-apps#self-builds)
or use [webmail](#webmail).

1. [Install](install.md#review-and-install) with `--devices` and set the
   [provisioning token](#accounts-and-access). Include each self-build’s base bundle ID.
2. Copy the server address from **My account → Apps** or scan the code in Courier
   on iPhone. Check the host and use the Access login shown. Add a passkey if
   prompted, then check the mailbox and choose **Allow with passkey**.
3. In the app, **Settings → Mailbox** controls personal From addresses and notification
   apps. [Shared inboxes](#shared-inboxes) appear under the same login.

In **Server → App links**, choose **Use Courier’s invite** or paste your own
`https://testflight.apple.com/join/…` link. Check enrollment and notifications,
then **Review links** and approve with a passkey. Leave the invite blank to hide it.
Set a GitHub repository link to point members at your own builds.

### Notification delivery

- **Self-build** · For a push-enabled build, set the Apple push key, key ID and team ID
  in **Server → Integrations**. Allow the app ID in **Mailbox → Notification Apps**
  if you restrict topics. Ad hoc Mac builds and the Simulator have no push.
- **TestFlight** · In **Server → Integrations → Notification relay**, enter the publisher’s
  HTTPS endpoint and installation token together. No Apple key is needed on this route.
  This overrides a Worker’s `PUSH_RELAY_URL` and `PUSH_RELAY_TOKEN` until removed.
  Both routes can coexist. Review [what the relay sees](extensions/apns.md#encrypted-delivery).

Relay and shared alerts start off. Each member chooses alerts per mailbox in **Settings →
Notifications**. Verify delivery with synthetic mail on a real device. **Test on This Device**
is local. Also check a suspended phone, alerts off and revoked access.

<details>
<summary>Operating a publisher relay</summary>

Use a separate Worker from `wrangler.publisher.jsonc` with its own production APNs
credentials, a custom HTTPS route and `PUSH_RELAY_KEYS` containing comma-separated
lowercase SHA-256 hex digests of installation tokens. Remove a digest to revoke a tenant.
The relay accepts production pushes to `net.alexmiller.courier`. Give each installation its own token.
The [rate limit](../wrangler.publisher.jsonc) applies per installation and
[Cloudflare location](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
Use a unique namespace ID within your account. Keep request logging off.
Cloudflare behavior checked 2026-12-13.

To check setup without sending, POST `{}` to `/v1/alerts`. Expect `403` without
credentials and `400` with the installation’s bearer token. Verify delivery on a
registered device separately.

</details>

### Other clients

The default hostname requires Cloudflare Access. For other clients, choose a separate
[client hostname](install.md#review-and-install) at install time. Require WARP or expose
only protocol routes. Admin and MCP stay on the Access hostname.

In **Server → Other clients**, enable the protocols you need. Each person creates
a password under **My account → App permissions** for one device. Use the primary address as the
username. Revoke the password there when you're done.

| Data | Discovery on the client host |
| --- | --- |
| Mail | `/.well-known/jmap` |
| Calendars | `/.well-known/caldav` |
| Contacts | `/.well-known/carddav` |

Use HTTPS. JMAP accepts Basic or a Bearer app password. DAV accepts Basic. The client
must support the protocol and authentication method. IMAP, POP and SMTP submission
aren't available. Test create, edit, sync and delete on a second device before switching.
JMAP clients need multi-account support for shared inboxes. Use HTTPS for shared
requests. App passwords use polling. Enrolled devices also receive WebSocket updates.
Internal notes and mentions require the [collaboration extension](extensions/collaboration.md).
Courier sorting and activity also require [extension support](extensions/).

## MCP

Install with `--devices --mcp` and set the [provisioning token](#accounts-and-access).
In **My account → Security → Agents**, create a key. Configure the client with
the displayed credentials for `/mcp`. Never paste credentials into a prompt.

Keys start with personal mail access. To grant settings access under **App permissions**,
choose **My account** or, for an admin’s own keys, **Server admin**.

1. `settings_list` returns the account’s operations, mailbox state and directory
   version. Admin grants also get `server.operations` and installation settings.
   For Access sync, set `includeAccess` to true. Pass the exact `add`, `remove`
   and `revision` from `server.access` to `settings_plan` with `op` set to `access`.
2. `settings_plan` previews a change against that version. For a [mailbox setting](extensions/settings.md),
   pass `mailbox.state` as `state` and encode the value as `valueJSON`.
   Check `mailbox.preferences` for defaults and approval requirements.
3. `settings_apply` accepts the plan ID for splits and calendar alert preferences.
   To reverse an edit, pass the returned `undo` to `settings_plan`.
   For other changes, open the returned URL and confirm the details with a passkey.
   Credentials, delegation and Google consent stay in the browser.

### Shared inbox agents

Members grant access per key and shared inbox. In **My account → App permissions**,
find the shared address, choose a personal key and select **Read mail**,
**Read and draft** or **Read, draft and send**. Drafting requires Organize and sending
requires Send. Enable **Include internal notes** to let the agent read notes. Agents
with draft or send access can then post notes too. Confirm with a passkey.

The MCP tool `shared_jmap` lists the key’s grants. Pass one `accountId` and repeat it
in each entry of `methodCalls`. An agent can read mail without marking it read for anyone.
Use `Email/set` to create a message in Drafts with `$draft`. To send, use
`EmailSubmission/set` to submit a draft. Omit `onSuccessUpdateEmail` and
`onSuccessDestroyEmail`. Agents cannot dismiss or edit existing messages.

Choose **No access** to revoke the grant. Changing a member’s inbox role clears their
grants for that inbox. Courier checks permission again before delivery and holds queued
mail if the sender has lost access.

## Recovery

In **Server → Recovery**, back up each mailbox. Keep the epoch and directory snapshot
reference. Copy the bucket, installation state and recovery keys offsite. Store keys separately.
Mail objects contain private data. A deployment operator with infrastructure access can read it.

Restore a mailbox to a new object ID. Leave it quarantined for a drill. For a real recovery,
pause client writes, check the restore report, then review and approve activation.
If interrupted, resume in **Recovery** or cancel with a passkey. A committed activation finishes on the new mailbox.
Reconnect Google and re-enter SMTP passwords. Check device tokens in Cloudflare Access
when revoking a restored device. Its provider token ID isn't in the mailbox backup.
Reconcile held sends against the destination before releasing any. Never retry an
unknown send automatically.

Restore holds an unmatched earlier receipt that exactly matches a later deleted
delivery. **Server health → Repair delivery** can recover it. Retrying that batch
can bring back deleted mail.

The directory snapshot excludes device passwords, service identities and agent permissions.
[Verify and export the snapshot](upgrade.md#verify-a-directory-backup) before relying on it. Reissue credentials after rebuilding. Full tenant loss still requires manual reconstruction. Keep the original tenant until you've
tested your recovery path. Existing single-user installations need a separate migration.

## Server health

Open **Server → Server health** to see receipt, job, sending,
Google and replica counters across active mailboxes. Unavailable and suspended mailboxes
are excluded. Check Cloudflare queue and storage metrics separately.

After fixing the cause, confirm the mailbox and count under **Repair delivery**.
Retry up to 10 failed receipts or rebuild missing Sent copies at a time. This never
resends mail or retries forwarding. Refresh to check the result.

**Download support report** exports only the check time, aggregate counts and
suggested actions. Review it before sharing.

### Automated monitoring

To poll numeric health, replica and backup metrics without adding service tokens to `/admin`,
protect `https://<PUBLIC_ORIGIN>/monitoring/health` with a dedicated Cloudflare Access application
and set its audience in `ACCESS_MONITOR_AUD`. `GET /monitoring/health` returns JSON counts and
backup/replica state for every active mailbox (no mail content, addresses or secrets), or `404`
when `ACCESS_MONITOR_AUD` is unset.

## Mac and iPhone shortcuts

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

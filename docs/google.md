# Google connections

**Server admin** · Open **Server → Integrations → Google Cloud setup**. One Web client
serves the household. You can also **Copy agent prompt** there. No redeploy.

**Everyone** · Open **My account → Google connections**. Check the mailbox shown.
Your Google address can differ from your Access login.

| To do this | Choose |
| --- | --- |
| Keep Gmail up to date, read-only | **Sync Gmail** |
| Copy Gmail and disconnect | **Import once** |
| Import mail without a Cloud project | [Google Takeout](https://takeout.google.com/) → extract the MBOX → **Import file** |
| Import a calendar or follow changes | **Read only** → **Add Google calendar** → **Import once** or **View only** |
| Edit events in both places | **Allow edits** → **Add Google calendar** → **Two-way** |

## Configure the server’s Google project

<details>
<summary>Set up a Google Cloud project and Web client</summary>

1. [Create a project](https://console.cloud.google.com/projectcreate) or select your own.
   Keep it selected throughout. [Enable](https://developers.google.com/workspace/guides/enable-apis)
   the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com),
   [Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com) or both.
2. In [Google Auth Platform](https://console.cloud.google.com/auth/branding), enter the app
   name and contact emails. For a household, use **External**. In
   [Audience](https://console.cloud.google.com/auth/audience), add each Google address
   under **Test users** while testing. See the audience choices below for solo or Workspace use.
3. In [Data Access](https://console.cloud.google.com/auth/scopes), add the scopes for your
   features. **Google Cloud setup → Show scopes** lists the exact values Courier requests.
   Google lists `email` as [`userinfo.email`](https://developers.google.com/identity/protocols/oauth2/scopes).
4. In [Clients](https://console.cloud.google.com/auth/clients), create a **Web application**.
   Under **Authorized redirect URIs**, paste the exact value from **Copy URI**.
   Keep `/admin/google/callback` behind Access. Courier polls Google for changes.
5. [Download the JSON](https://developers.google.com/identity/protocols/oauth2/web-server#creatingcred)
   before closing the creation dialog. Keep it private. In **Server → Integrations**,
   choose **Add client**, select the file and confirm with your passkey. Changing the
   client ID later requires members to reconnect.

</details>

<details>
<summary>Choose an audience and keep sync running</summary>

- **External** works across Google accounts. During **Testing**, Google
  [expires these grants after seven days](https://developers.google.com/identity/protocols/oauth2#expiration).
  For ongoing sync, review [publishing and verification](https://support.google.com/cloud/answer/15549945),
  then reconnect after moving to **In production**.
- **Internal** is for accounts in one Google Cloud organization. Workspace policies
  may require administrator approval.
- [Personal](https://support.google.com/cloud/answer/15544987) is for the creator’s Google
  account only. It has no seven-day test expiry. You can’t switch it to another audience
  later. Use [personal setup](https://console.cloud.google.com/auth/overview/personal)
  only if you’ll never link a second Google account.

[Gmail read access](https://developers.google.com/workspace/gmail/api/auth/scopes) is restricted.
Check [verification requirements and exceptions](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)
and the [Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)
for your use, including backups and connected processors. Google guidance checked 2026-12-13.

</details>

<details>
<summary>Agent handoff</summary>

- Confirm the project, Google accounts and features. Ask before creating resources,
  enabling APIs or publishing. Use the [API service names](https://developers.google.com/workspace/guides/enable-apis)
  for the selected features.
- With [admin MCP](run.md#mcp), read `settings_list`. Use `server.googleSetup.redirectUri`
  and the union of the needed `server.googleSetup.scopes` entries (`gmail`, `calendar`,
  `calendarWrite`). Without MCP, use **Google Cloud setup** in admin.
- Check for `GOOGLE_OAUTH_CLIENT` in `server.secrets` before suggesting a change.
  Once the operator is ready, `settings_plan` takes the current version and
  `{"op":"secret","key":"GOOGLE_OAUTH_CLIENT","remove":false}` as `input`.
  Return the approval URL. The operator handles the download, upload and passkey.
  Keep JSON, secrets and tokens out of chat, tools and logs.
- Have each person authorize their own account. Report what was verified and what
  still needs sign-in.

</details>

## Verify the connection

Check **Gmail activity** or open the calendar list. For sync, change a label or test
event in Google and confirm it appears in the right Courier mailbox after the next
check. Repeat with a second member before moving the household.

<details>
<summary>Fix a sign-in or sync problem</summary>

- **Redirect mismatch** · Compare [Authorized redirect URIs](https://developers.google.com/identity/protocols/oauth2/web-server#httprest)
  with **Copy URI**. Match the scheme and host. The callback has no trailing slash. Use the Web
  client from the selected project.
- **Access blocked** · Check the audience, test users and Workspace policy. If consent
  was partial or the browser session changed, start again in **Google connections**.
- **403 or 429** · Check API enablement and project quota. After a restore or revoked
  consent, reconnect the same Google account and verify another sync. Refresh tokens
  are excluded from journal and checkpoint backups.

</details>

## Import and reconcile mail

<details>
<summary>Gmail labels, duplicates, limits and removal</summary>

- **Import once** and **Sync Gmail** include all messages, including
  drafts, sent, spam and trash. The Gmail API is read-only. Imports do not submit
  drafts, run forwarding or opt into contextual processing.
- The server records a history cursor before listing, imports raw MIME and
  dates, and catches up via [Gmail history](https://developers.google.com/workspace/gmail/api/guides/sync).
  Ongoing checks run about every five minutes. An expired cursor starts a relist.
  Pause and resume retain progress. Rescan restarts listing and keeps mappings.
  Check project [quota](https://developers.google.com/workspace/gmail/api/guides/quotas)
  before large imports. Transient failures retry with backoff.
- **Google Takeout** accepts an extracted Gmail MBOX with
  [label headers](https://support.google.com/mail/answer/10016932?hl=en). Only English system labels map to Gmail folders and flags.
  Use the Gmail connection for other languages. The browser reads the file incrementally and uploads one message at a time.
  Keep the tab open. Select the same file to resume. Inspect the reported
  message numbers for unreadable entries. A server error stops the import.
  The reader expects dated `From ` envelope lines.
  Both paths skip messages over 12 MiB raw. Compare the local counts with
  Google before relying on a migration. Takeout skips are reported in the tab.
  The exception list shows at most 100 records. The counts include all records.
- Refresh Gmail activity to compare counts, bytes and exceptions. Labels map
  to system mailboxes, flags and flat user folders. Exact byte matches to an
  existing message are linked without changing its folders. A Message-ID match
  alone keeps both copies for review. Takeout can add headers, so overlap
  between imports may need manual reconciliation.
- Local folder and flag overrides take precedence. Locally deleted imports stay
  deleted on rescan. Removing a message from Gmail keeps its local copy.
  **Unlink** forgets the local refresh token and keeps the copies. One-time
  imports discard the token automatically after catch-up.
- **Purge with passkey** requires the exact address and passkey approval
  after completion or unlink. It removes the source mappings and unchanged
  copies exclusive to that Gmail source in background batches. Refresh to
  check progress. Linked, locally edited and ambiguous copies may remain.
  Review retained messages, Takeout imports and folders manually. Existing backups follow their retention policy.

</details>

## Calendar and recovery

<details>
<summary>Changing access or unlinking</summary>

The picker shows up to 250 calendars. Two-way sync requires write consent and a
writable calendar. Reconnecting read-only downgrades that Google account’s two-way
mirrors. Unlinking a calendar keeps local events. Revoking access at Google can
[revoke other grants in the same project](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke).

</details>

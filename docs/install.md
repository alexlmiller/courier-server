# Installing Courier with an agent

Follow [AGENTS.md](../AGENTS.md#install) from a clean checkout of the reviewed release.
Start on an isolated Cloudflare zone. The agent runs the installer. The operator signs
in, approves charges and changes, and controls recovery. Never paste keys, tokens or
private provider output into chat.

From the reviewed checkout, give your agent this prompt.

```text
Set up Courier in my Cloudflare account. Follow AGENTS.md and docs/install.md.
Start behind Access on a spare domain. Ask who needs a mailbox, what we’ll share
and which apps, Google connections and agents we’ll use. Plan for any device IDs,
other clients, delivery and sending we’ll need later. Show me the plan, cost and
recovery steps before making changes. Leave live delivery and sending off until
I approve each. Help me sign in, save a draft in webmail and reopen it.
```

## Check the local tools

Select Node 22.12+ and the pnpm version in [package.json](../package.json) under
`packageManager`. Prefer Node 24. If pnpm is missing or its version differs,
use `corepack pnpm` in place of `pnpm`, or `npx --yes pnpm@10.28.0` without Corepack.

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm --silent mail doctor --json
```

Without `--account`, `doctor` checks Node and the pinned Wrangler locally. Expect
`pending` even with a valid CLI login. It hasn't checked access to Cloudflare yet.

## Cloudflare sign-in

Choose one method. Check [the Cloudflare tools and agent instructions](../AGENTS.md#working-with-cloudflare)
before using the CLI.

**CLI** · Run without `CLOUDFLARE_API_TOKEN`. Check `cf auth whoami` and
`pnpm exec wrangler whoami` locally. If a login is missing, run `cf auth login` or
[`pnpm exec wrangler login`](https://developers.cloudflare.com/workers/wrangler/commands/general/)
as needed. Have the operator approve each browser login. Confirm both can access the
selected account. Courier uses `cf` for Access, DNS and mail and Wrangler OAuth for
Workers and storage. OAuth may grant broader permissions than a scoped token.

The examples below use `--cf` for remote commands. The local `keys` command doesn't accept it.

**Scoped token** · Omit `--cf`. Have the operator provide a short-lived
[API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
as `CLOUDFLARE_API_TOKEN` locally. Scope it to the selected account and zone. Read
permissions suffice for discovery. A successful read cannot prove write access.

| Scope | Permissions for installation |
| --- | --- |
| Account | [Workers Scripts Write](https://developers.cloudflare.com/api/workers/domains/methods/update/), Workers R2 Storage Write, Workers KV Storage Write, Queues Write, Access Apps and Policies Write, Access Organizations Read |
| Zone | Zone Read, Zone Settings Read, DNS Read, Workers Routes Read, Email Routing Rules Read |
| Options | Access Service Tokens Write for `--devices`, Zero Trust Read for `--gateway-check`, Email Sending Read for `--send`, Email Routing Rules Write for `--route` |

If Wrangler can’t read the selected account, check [account permissions](https://developers.cloudflare.com/api/resources/accounts/methods/get/)
before adding Account Settings Read. Keep DNS and zone routes read-only.

## Prepare Cloudflare

Check what the account already has. Get approval for any changes or charges first.

- Confirm the zone is active and Workers Paid, R2 and Queues are enabled. Check
  billing, usage limits and an offsite backup destination. [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/)
  starts at $5 per account per month plus usage. Budget for storage, requests, replicas,
  queue traffic, optional sending and offsite copies. Imports are separate. Checked 2026-12-13.
- Use an existing Zero Trust team or create one. Test the operator's external identity
  provider and a separate recovery path. Use an independent `--owner` login outside this
  mail domain. Choose a new Worker name and unused hostnames. The default `mail.<domain>`
  is publicly resolvable. Access gates HTTP. Internet mail still reaches Cloudflare MX.

## Review and install

This example sets up one mailbox with [device enrollment](run.md#clients) and
support for [MCP keys](run.md#mcp). Omit `--mcp` for apps alone or both `--devices` and `--mcp`
for [webmail](run.md#webmail) alone. For self-builds, include `--app-id` now.
You can use webmail while setting up the apps.

Ask whether the operator wants to test delivery or sending. Include `--route` or
`--send` in the initial plan if needed and check the prerequisites below. Neither
option activates mail during deployment. You can't add options with `resume`.
Confirm the bundle IDs and any [separate client hostname](run.md#other-clients) before approval.
Adding bindings or Access apps later needs a separate infrastructure change. Keep the
original Worker, directory, storage and keys when changing an existing installation.

Set `ACCOUNT_ID` to the selected account ID and replace the sample domain and addresses.
Run the command first with `doctor` in place of `plan` to check access without saving a
plan. Resolve any issues, then run `plan` with the same options.

```sh
pnpm --silent mail plan --cf --json --account "$ACCOUNT_ID" --domain example.org \
  --owner ops@example.net --address owner@example.org --devices --mcp
```

Stop on `blocked` and resolve conflicts. A ready plan saves local progress in
`.courier/` without changing Cloudflare. Review the account, zone,
team, DNS summary, existing catch-all, new resources, release hash and costs. Use
`--instance` and `--host` to avoid conflicts. To include extra options, rerun the plan
before installation.

- `--member` is repeatable. It permits an Access login. Create each corresponding mailbox in
  **Server → Accounts**. A [shared inbox](run.md#shared-inboxes) has no login.
  [Sync logins](run.md#accounts-and-access) when membership changes.
- `--devices` creates a Service Auth policy with an unused seed token. `--mcp` adds a
  separate [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
  app. Together they add a second policy and seed for agent keys. Seed secrets are discarded.
  Reserve capacity under the [service token quota](https://developers.cloudflare.com/cloudflare-one/account-limits/)
  of 50 per account, checked 2026-12-13. Set a separate [provisioning token](run.md#accounts-and-access)
  for enrollment. Keep the installer token out of the Worker.
- For self-builds, add `--devices --app-id org.example.courier`. Repeat `--app-id` for
  other approved base bundle IDs. Each adds exactly `<id>:/oauth/callback` to `/enroll`.
  The official app callback stays enabled. Changing a download link has no effect on enrollment.
  Existing deployments need a reviewed configuration rollout with the comma-separated base
  IDs in `COURIER_CALLBACK_SCHEMES`. Keep APNs topic selection separate.
- `--client-host clients.example.org --gateway-check UUID` requires an existing Gateway
  posture check and [Cloudflare One Client authentication](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/client-sessions/).
  Alternatively `--client-host clients.example.org --public-client` publishes a separate
  protocol endpoint without Access. Configure edge rate limits first. This requires
  `--publish clients.example.org` on apply and resume. Enable protocols and issue per-device
  credentials in admin. Verify each client before relying on it.
- `--send` requires an enabled [sending domain](https://developers.cloudflare.com/email-service/)
  and adds the Email binding. Sending remains disabled until enabled in admin.
- `--route` plans a single literal recipient on an already active [Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/)
  zone. This takes precedence over the catch-all for that address. The installer leaves
  MX, SPF, DKIM, DMARC and existing rules unchanged. Provider migration is manual.

After the operator approves the exact plan, deployment, charges and local key creation,
set `PLAN` to the returned `planId` and `KEYS` to a new absolute JSON path outside the
checkout.

```sh
pnpm --silent mail keys --keys "$KEYS" --json
```

Have the operator protect a separate offline copy of the keys before proceeding.

```sh
pnpm --silent mail apply "$PLAN" --cf --approve "$PLAN" --keys "$KEYS" --json
pnpm --silent mail verify "$PLAN" --cf --json
```

Apply checkpoints resource IDs, creates Access before attaching hosts, and uploads
`INSTALL_KEY` and `BACKUP_HMAC_KEY` via [Wrangler](https://developers.cloudflare.com/workers/configuration/secrets/).
Verify checks resource ownership, Worker version and bindings, cron, queues, private storage,
Access and anonymous HTTP responses. Resolve any `failed` checks before cutover.
Expect `pending` after automated checks pass. Report each remaining check to the
operator and complete it separately.

- Open the admin URL from `verify`. Have the operator sign in and register a passkey.
  [Save and reopen a draft](run.md#webmail). Test [recovery](run.md#recovery), take a signed checkpoint and rehearse a quarantined
  restore before bulk import.
- With `--devices`, set the [provisioning token](run.md#accounts-and-access), then
  [enroll](run.md#clients) and revoke a test device. Each person chooses whether to
  [grant their agent access](run.md#mcp).

The example leaves incoming mail and sending off. For a plan that includes `--route`,
get separate approval for the exact recipient before switching delivery.

```sh
pnpm --silent mail resume "$PLAN" --cf --approve "$PLAN" --cutover owner@example.org --json
pnpm --silent mail verify "$PLAN" --cf --json
```

With consent, confirm that one test message arrives exactly once. Check both destinations.
For `--send`, get separate approval to enable sending in admin, then test a reply,
delivery, DKIM and Sent. Revoke the installation token after verification if you used one.

## Recovery

Back up `.courier/` privately alongside the release. It contains IDs and addresses.
Resume the same release and plan with `resume` in place of `apply` and the same key file.
Inspect ambiguous provider changes in Cloudflare. Unknown resources and drift stop the
installer. Reconcile them manually before retrying. After a crash, confirm the recorded
process stopped before clearing `.courier/install.lock`.

To roll back, disable only the new routing rule, reconcile in-flight receipts and remove
new custom hostnames before changing Access. Keep the Worker, storage, keys and checkpoints
until mail is accounted for. This installer handles new installations. Use the [upgrade tool](upgrade.md) for code changes.

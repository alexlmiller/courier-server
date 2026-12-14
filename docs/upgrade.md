# Code-only Worker upgrades

Use the reviewed release, pinned dependencies and the original [installation](install.md)
directory `.courier/`. Back up the directory and keep the previous release. Stop other deploys.
Use the installation token or append `--cf` to each command for both CLI logins.

```sh
node tools/upgrade.mjs plan "$INSTALL_ID" --account "$ACCOUNT_ID" --host "$HOST" --json
```

Plan checks the account, protected origin, resource IDs, live version, bindings and edge
responses. It runs a local Wrangler dry run. Review the returned `change`, release, bundle
hash, Durable Object tags and storage compatibility. Changes to configuration or infrastructure
require a separate rollout.

Take and verify a fresh checkpoint for every mailbox, retain directory state and keys,
and rehearse recovery in isolation. Compare the account and Google migrations and directory
format with the previous release. `--checkpoint` takes a nonsecret reference. `--compatible`
records the operator's compatibility assessment. The tool cannot prove either condition.
After approval of the exact change and full traffic switch, run

```sh
node tools/upgrade.mjs apply "$INSTALL_ID" --account "$ACCOUNT_ID" --host "$HOST" \
  --approve "$CHANGE" --checkpoint "$CHECKPOINT_REF" --compatible --json
node tools/upgrade.mjs verify "$INSTALL_ID" --account "$ACCOUNT_ID" --host "$HOST" --json
```

Apply stages a [Worker version](https://developers.cloudflare.com/workers/versions-and-deployments/),
compares the bundle and bindings, rechecks the active version and switches all traffic.
It leaves triggers, routes and secrets in place. Verify checks the live release and records
the verified version in local installation state. Confirm authenticated reads, queue health,
receipt processing and backups separately.

## Interrupted change or rollback

Run `verify` before retrying. It finishes local bookkeeping when the intended version is live.
If the original version remains live, confirm in Cloudflare that promotion stopped before
adding `--abandon "$CHANGE"` to `verify`. This clears only the pending local change after
rechecking the original release. If the new code is live but fails verification, review the
recorded original version and storage compatibility. With separate approval, use Cloudflare's
dashboard to restore that exact compatible version, then verify and abandon the pending change.
Investigate any other live version manually.

For a [rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
to the immediately preceding recorded version, append `--rollback` to both `plan` and `apply`.
Use the new change ID, a fresh checkpoint and separate approval. Verify again. Worker rollback
leaves stored data unchanged. If the old code cannot read current data, preserve all receipts,
pause optional processing and deploy a compatible forward fix. Rehearse any restore separately.

The installer records the mailbox schema version. Upgrades refuse a known downgrade.
Rollbacks require both versions and reject an older target. For an installation
without recorded versions, compare its source and migrations before a forward upgrade.
The Worker refuses to open a mailbox with a newer schema.

## Verify a directory backup

Use Node 24 offline. Download the encrypted R2 object recorded during
[recovery](run.md#recovery). Keep its exact object key as the first argument.

```sh
pnpm mail verify-directory "directory/$INSTANCE_ID/$VERSION.json" \
  --snapshot "$SNAPSHOT_FILE" --keys "$RECOVERY_FILE" --json
```

This checks the installation key, version, owner, account and writer IDs,
addresses, memberships and sealed credentials. It prints counts. Add
`--output /private/path/metadata.json` to create a new owner-only file outside
the checkout for a manual rebuild. It contains private account data. Integration
secrets stay encrypted. Keep the original keys.

This command cannot verify live mailbox objects or restore a lost directory.
Compare each writer with its checkpoint and Access login before enabling traffic.
Review changes since the snapshot. Reissue app passwords, re-enroll devices
and agents and reapprove delegated permissions. Snapshots omit those grants
and pending changes. Verify Access policies separately.

# Development

Run these checks from the checkout root with [the installer’s Node and pnpm versions](install.md#check-the-local-tools).

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm exec vitest run test/triage-cold-start.test.ts  # sorting with synthetic mail
python3 -m unittest discover tools/maildir-export
```

`src/index.ts` routes requests. `src/household/` resolves accounts and permissions.
`src/account/AccountDO.ts` owns mailbox state. [Extensions](extensions/) cover the
Courier-specific JMAP methods. The checked-in Wrangler template has no tenant credentials.

`pnpm build:webmail` compiles `webmail/src/` and embeds the browser client in
`src/webmail-assets.gen.ts`. Dev, checks, install and upgrade build it automatically.
Rebuild after editing the client during `pnpm dev`. The Worker serves it under
`/webmail/` on the Access host.

The generated MIME and calendar module is included. To rebuild it, match
[the Rust toolchain](../mailcore/rust-toolchain.toml) and the wasm-bindgen version in
[Cargo.lock](../mailcore/Cargo.lock), then run `scripts/build-mailcore.sh` and
`(cd mailcore && cargo test --locked)`.

## Offline login evaluation

Use Node 24. Keep private inputs outside the checkout. The runner reads one JSON
object per line from stdin and prints aggregate counts without storing mail.

```sh
node --experimental-transform-types tools/login-study/run.mjs < "$HOME/private/login.jsonl"
node --test tools/login-study.test.mjs
```

Supply `rawBase64` (RFC 822 bytes) and `authFrom` (the verified address from delivery,
or null). Optional `label` and `previous` each contain `{code: string | null, links: string[]}`.
Label independently of previous predictions. Use `{code: null, links: []}` for a negative
and omit `label` for coverage only. Include missed challenges and unrelated mail.
Hold out newer messages and unfamiliar templates. Compare paired results by action
type. A wrong value counts as both a miss and a false action. Null rates have no denominator.
The replay runs without delivery effects or personal template corrections.

## Offline inbox evaluation

For the [shipping filter](extensions/spam.md#hybrid-filter), run
`pnpm exec vitest run test/hybrid*.test.ts test/spam.test.ts`. Reproduce the
[public starter](../THIRD_PARTY.md#spam-starter) separately. The comparisons below
can use larger histories, decoded HTML and domain rankings unavailable at delivery.

Run with Node 24 and one mailbox per process. Keep inputs and reports outside the
checkout. The runner reads JSON Lines from stdin, trains in memory and prints only
aggregate counts. It has no mailbox connection or model export.

```sh
node --experimental-transform-types tools/inbox-study/run.mjs \
  2025-02-01 2025-03-01 2025-04-01 < "$HOME/private/inbox.jsonl"
```

To compare sender domain popularity, put `--domain-ranks /path/to/ranks.csv` before
the dates. Supply a local [Tranco](https://tranco-list.eu/) snapshot predating the
sample, with no header and ascending `rank,domain` rows through rank 1,000,000.
The study estimates top 100,000 and top million membership with Bloom filters.
It does no online lookups. Popularity does not authenticate a sender.

The three UTC dates end training, validation and testing, respectively, each exclusive.
Every row needs `time` (Unix milliseconds) and `thread` (a stable string). For outgoing
mail set `sent: true`. Incoming mail also needs `from` (address), `subject`, `preview`
(strings) and `junk` (boolean). Optional booleans are `trash`, `star`, `bulk`,
`isReply` and `attachment`. Exclude drafts. Supply only the first 500 subject and
170 preview characters. Never pass attachments, bodies or credentials.

For a delivery replay, add `delivery` to every incoming row. Generate it in
the local importer with [deliverySignals](../tools/inbox-study/delivery.mjs)
`(parsed, html, rank, origin)`. Pass Courier's parsed message, decoded HTML,
the same [rank lookup](../tools/inbox-study/ranks.mjs) throughout (or omit for
no ranking), and the message's [authentication origin](../src/account/spam.ts).
Use `{ ownerImport: true, noReceipt: true }` only for a verified owner Gmail
import. Keep raw mail in the importer. Treat these numeric features as private.

To compare sender history, supply delivery signals and optional `recipients` on
verified Sent rows (an array of To, Cc and Bcc addresses excluding self). Supply
`contact: true` only for an exact From address saved at arrival. Omit it for an
undated address book. The evaluator requires authenticated incoming addresses and
freezes earlier mail at the start of the test. Earlier stars and Junk labels still
reflect the supplied snapshot.

The study drops duplicate sender, subject and preview combinations. Each thread
contributes only in its earliest window. `synthetic` fits [test examples](../test/cold-start.json).
For Important, `conversations` adds [synthetic correspondence](../tools/inbox-study/scenarios.mjs).
`structural` fits the same boolean signals on private history. Bayes uses private sender and
text tokens. The study omits delivery rules and sender overrides.

- **Spam** uses the Junk label. Trash alone counts as non-Junk. The study also fits
  Bayes without those Trash rows. Calibrated thresholds exclude all validation
  negatives. Inspect test mistakes separately. `either` combines the two calibrated
  detectors. With a ranking file, `withDomainRanks` adds a third detector using
  popularity. `reviewWithDomainRanks` lets that detector flag up to 2% of validation
  negatives for review. Test error rates can be higher. A null result means
  insufficient data or no usable cutoff.
- **Delivery** fits boosted trees to mailbox history. `spam.delivery.calibrated`
  holds out validation to choose a cutoff. The fixed cutoffs `at95` (0.95) through
  `at10` (0.10) train on both earlier windows. `kernel85`, `kernel50` and
  `kernel25` compare kernel ridge regression on their last 1,536 messages.
  Scores are experimental. Compare false positives on all non-Junk
  and on unfamiliar sender domains. Reserve fresh mail after selecting a cutoff.
- **Sender history** under `spam.delivery.history` reports coverage for Sent recipients,
  contacts, protected senders and repeated Junk. Compare its `kernel50` and `at50`
  against the same scores without history. Sent recipients and contacts are protected.
  Without conflicting labels, an earlier star or two non-Junk threads with at least
  one message outside Trash also protect a sender. Two Junk threads without a
  non-Junk example or contact relationship add a flag. Strict DMARC failures keep
  their baseline decision.
- **Important** measures stars or a same-thread sent response within 48 hours among
  the highest-ranked 10% of eligible non-Junk mail. With delivery signals,
  `important.contacts` prioritizes personal messages from contacts and Sent
  recipients within the same budget as `conversations`.
  `important.delivery` fits boosted trees to training-window engagement. Only the latest incoming message
  before a response gets credit. The final 48 hours of each window are excluded.
  A test sender is unseen if absent from earlier incoming mail. Stars and Junk reflect
  the supplied snapshot. Treat engagement as a proxy for importance.

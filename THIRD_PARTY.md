# Third-party code and attribution

Courier Server is derived from cf-mail-server, by Alex Miller and contributors.
Both use AGPL-3.0-only.

## Dependencies

| Package | License | Used for |
| --- | --- | --- |
| [hono](https://github.com/honojs/hono) | MIT | Worker routing |
| [@modelcontextprotocol/server](https://github.com/modelcontextprotocol/typescript-sdk) | Apache-2.0 | MCP endpoint |
| [@cloudflare/workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider) | MIT | OAuth 2.1 for the MCP endpoint |
| [zod](https://github.com/colinhacks/zod) | MIT | MCP tool input schemas |
| [mail-parser](https://github.com/stalwartlabs/mail-parser) 1.0.4 | Apache-2.0 OR MIT | mailcore: MIME parsing |
| [mail-builder](https://github.com/stalwartlabs/mail-builder) 2.0.1 | Apache-2.0 OR MIT | mailcore: MIME building |
| [calcard](https://github.com/stalwartlabs/calcard) 0.3.14 (with chrono-tz) | Apache-2.0 OR MIT | mailcore: iCalendar bounds and recurrence expansion |
| [serde](https://github.com/serde-rs/serde), [serde_json](https://github.com/serde-rs/json) | Apache-2.0 OR MIT | mailcore: JSON across the WASM boundary |
| [base64](https://github.com/marshallpierce/rust-base64) | Apache-2.0 OR MIT | mailcore: attachment data |
| [chrono](https://github.com/chronotope/chrono) 0.4 (already in calcard's tree) | Apache-2.0 OR MIT | mailcore: resolving local times across DST changes |
| [wasm-bindgen](https://github.com/rustwasm/wasm-bindgen) (generated glue in `src/mailcore/gen/`) | Apache-2.0 OR MIT | WASM imports that mail-builder's clock needs |

## Spam starter

[PhishPLENS v1.0](https://doi.org/10.5281/zenodo.23579138) by Aleksandra Rząca,
Wojciech Matuszyński, Łukasz Faber and Kamil Faber (2026) is licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Courier converted 624 English
and Polish messages in the public dataset’s `private` and `university` collections to
numeric features. It combined phishing and spam labels and fitted a regularized logistic
model. [The starter](src/account/hybrid-starter.ts) includes aggregate coefficients
and a cutoff. The archive stays outside the checkout.

With Node 24 and Python 3, verify the published `PhishPLENS.zip` and reproduce the
fit. Append `--write` to regenerate the fitted parameters.

```sh
node --experimental-transform-types tools/inbox-study/build-starter.mjs /path/to/PhishPLENS.zip
```

The builder checks the SHA-256 digest. Its five evaluation folds group sender domains
and repeated message templates. Each fold sets its cutoff on its own training
split. The released coefficients use all 624 examples.

// SPDX-License-Identifier: AGPL-3.0-only
// Run in the same module environment as the offline evaluator.
import assert from "node:assert/strict";
import "./node.mjs";

const { deliverySignals } = await import("./delivery.mjs");

const from = [{ email: "origin@sender.example", name: "Synthetic" }];
const headers = [
	["Received", "from list.example by mx.google.com with ESMTPS"],
	["Authentication-Results", "mx.google.com; dmarc=pass header.from=sender.example"],
	["From", "Synthetic <origin@sender.example>"],
	["List-Unsubscribe", "<https://unsub.example/unsubscribe>"],
];
const parsed = { from, headers, headersTruncated: false, parts: [{ type: "text/html" }] };
const origin = { ownerImport: true, noReceipt: true };
const markup = '<a href="https://sub.sender.example/test">Example</a>';
const measure = (p) => deliverySignals(p, markup, () => 0, origin);
const clean = measure(parsed);
assert.equal(clean.authenticated, 1);
assert.equal(clean.ownLink, 1);
assert.equal(clean.unsubscribe, 1);
assert.equal(clean.list, 0);
assert.equal(deliverySignals(parsed).authenticated, 0);
assert.equal(measure({ ...parsed, headers: headers.slice(1) }).authenticated, 0);
assert.equal(
	measure({
		...parsed,
		headers: [["Authentication-Results", "untrusted.example; dmarc=pass"], ...headers],
	}).authenticated,
	0,
);
assert.deepEqual(
	clean,
	measure({
		...parsed,
		junk: true,
		star: true,
		trash: true,
		labels: ["SPAM"],
		headers: [
			...headers,
			["X-Spam-Status", "yes"],
			["X-Gm-Spam", "1"],
			["X-Gmail-Labels", "Spam"],
			["X-Forwarded-To", "recipient@example.org"],
		],
	}),
);
for (const n of Object.values(clean)) assert.ok(Number.isFinite(n));
assert.equal(
	deliverySignals(parsed, '<a href="https://sender.example@other.example/">test</a>').ownLink,
	0,
);

process.stdout.write(JSON.stringify(clean));

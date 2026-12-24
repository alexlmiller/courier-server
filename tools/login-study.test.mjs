// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as modules from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const run = fileURLToPath(new URL("./login-study/run.mjs", import.meta.url));
const options = { skip: !modules.registerHooks && "Offline study needs Node 24" };
const authFrom = "auth@private.example";
const link = "https://private.example/auth/callback?token=MustNeverPrint0123456789ABCD&lang=en";
const otherLink = link.replace("ABCD", "EFGH");
const none = { code: null, links: [] };

function message(subject, body) {
	const mime = [
		`From: <${authFrom}>`,
		"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=private.example",
		`Subject: ${subject}`,
		"Content-Type: text/html; charset=utf-8",
		"",
		body,
		"",
	].join("\r\n");
	return { rawBase64: Buffer.from(mime).toString("base64"), authFrom };
}

const codeMail = message(
	"Your sign-in code",
	"Your sign-in code is 012345. It expires in 5 minutes.",
);
const linkMail = message(
	"Your sign-in link",
	`<a href="${link.replace("&", "&amp;")}">Sign in to Private</a><p>This link expires in 5 minutes.</p>`,
);
const statement = message("Statement ready", "Your statement is ready to view.");

function execute(rows, extra = "", args = []) {
	const result = spawnSync(process.execPath, ["--experimental-transform-types", run, ...args], {
		input: `${rows.map((row) => JSON.stringify(row)).join("\n")}\n${extra}`,
		encoding: "utf8",
	});
	const output = result.stdout + result.stderr;
	assert.doesNotMatch(output, /private\.example|sign-in|statement|mustneverprint|012345|678901/i);
	for (const row of rows) if (row.rawBase64) assert.ok(!output.includes(row.rawBase64));
	return result;
}

function evaluate(rows) {
	const result = execute(rows);
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

test(
	"scores each action separately and pairs only messages with a previous prediction",
	options,
	() => {
		const label = { code: "012345", links: [] };
		const report = evaluate([
			{ ...codeMail, label, previous: { code: "678901", links: [] } },
			{ ...linkMail, label: { code: null, links: [link, link] }, previous: none },
			{ ...statement, label: none, previous: { code: "678901", links: [otherLink] } },
			// An untrusted header cannot turn an unauthenticated code into a sure action.
			{ ...codeMail, label, authFrom: null },
			linkMail,
		]);
		assert.equal(report.rows, 5);
		assert.equal(report.labeled, 4);
		assert.equal(report.unlabeled, 1);
		assert.deepEqual(report.sure.code.messages, {
			tp: 1,
			fp: 0,
			fn: 1,
			tn: 2,
			precision: 1,
			recall: 0.5,
		});
		assert.equal(report.anyTier.code.actions.tp, 2);
		assert.equal(report.sure.link.detected, 2);
		assert.deepEqual(report.sure.link.actions, {
			tp: 1,
			fp: 0,
			fn: 0,
			wrongValue: 0,
			precision: 1,
			recall: 1,
		});
		const { previous, sure, rows } = report.paired;
		assert.equal(rows, 3);
		assert.equal(sure.code.actions.recall, 1);
		assert.equal(sure.link.detected, 1);
		assert.deepEqual(previous.code.messages, {
			tp: 1,
			fp: 1,
			fn: 0,
			tn: 1,
			precision: 0.5,
			recall: 1,
		});
		assert.deepEqual(previous.code.actions, {
			tp: 0,
			fp: 2,
			fn: 1,
			wrongValue: 1,
			precision: 0,
			recall: 0,
		});
		assert.deepEqual(previous.link.actions, {
			tp: 0,
			fp: 1,
			fn: 1,
			wrongValue: 0,
			precision: 0,
			recall: 0,
		});
	},
);

test(
	"a different token in the same URL is a wrong action even on a correctly classified message",
	options,
	() => {
		const report = evaluate([{ ...linkMail, label: { code: null, links: [otherLink] } }]);
		assert.equal(report.paired, null);
		assert.equal(report.sure.link.messages.tp, 1);
		assert.deepEqual(report.sure.link.actions, {
			tp: 0,
			fp: 1,
			fn: 1,
			wrongValue: 1,
			precision: 0,
			recall: 0,
		});
	},
);

test("unlabeled inputs contribute coverage but no accuracy evidence", options, () => {
	const report = evaluate([{ ...codeMail, previous: none }, linkMail]);
	assert.equal(report.labeled, 0);
	assert.equal(report.sure.code.detected, 1);
	assert.equal(report.sure.link.detected, 1);
	assert.equal(report.paired.labeled, 0);
	assert.deepEqual(report.paired.sure.code.messages, {
		tp: 0,
		fp: 0,
		fn: 0,
		tn: 0,
		precision: null,
		recall: null,
	});
	assert.equal(report.anyTier.link.actions.precision, null);
	assert.equal(report.anyTier.link.actions.recall, null);
});

test(
	"rejects incomplete rows, malformed base64 and file arguments without partial output",
	options,
	() => {
		for (const result of [
			execute([]),
			execute([codeMail], '{"MustNeverPrint":'),
			execute([{ ...linkMail, authFrom: "someone@private.example" }]),
			execute([{ ...linkMail, rawBase64: `${linkMail.rawBase64}!` }]),
			execute([{ ...linkMail, previous: { code: null } }]),
			execute([{ ...linkMail, label: { code: 678901, links: [] } }]),
			execute([linkMail], "", ["/MustNeverPrint"]),
		]) {
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.match(result.stderr, /Login evaluation failed/);
		}
	},
);

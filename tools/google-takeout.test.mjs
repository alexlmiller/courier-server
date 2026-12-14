// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { SCRIPT } from "../src/google/ui.ts";

async function importArchive(middle) {
	const nodes = new Map();
	const getElementById = (id) => {
		if (!nodes.has(id)) nodes.set(id, { textContent: "", replaceChildren() {}, focus() {} });
		return nodes.get(id);
	};
	const posted = [];
	const fetch = async (path, options) => {
		if (path === "status")
			return Response.json({
				enabled: true,
				calendar: [],
				sources: [],
				exceptions: [],
				counts: [],
			});
		assert.equal(path, "takeout");
		posted.push(Buffer.from(JSON.parse(options.body).message, "base64"));
		return posted.length === 2 ? middle : Response.json({ status: "imported", duplicate: false });
	};
	runInNewContext(SCRIPT, {
		document: { getElementById },
		location: { search: "" },
		fetch,
		URLSearchParams,
		btoa,
	});
	const envelope = "From sender@example.test Tue Dec  1 12:00:00 2026\n";
	const first = Buffer.concat([
		Buffer.from("From: A\n\n>From A\n"),
		Buffer.alloc(65450, 0xfe),
		Buffer.from("\n"),
	]);
	const last = Buffer.from("From: B\r\n\r\nHello 👋\r\n");
	getElementById("file").files = [
		new Blob([envelope, first, envelope, "broken\n", envelope, last]),
	];
	await getElementById("start").onclick();
	return {
		posted,
		first,
		last,
		progress: getElementById("progress").textContent,
		error: getElementById("error").textContent,
	};
}

test("Takeout keeps original bytes across chunks and continues past a recorded exception", async () => {
	const { posted, first, last, progress, error } = await importArchive(
		Response.json({ status: "unreadable" }, { status: 422 }),
	);
	assert.deepEqual(posted, [first, Buffer.from("broken\n"), last]);
	assert.match(progress, /Complete with skips · 3 processed .* 1 unreadable \(message 2\)/);
	assert.equal(error, "");
});

test("Takeout pauses on unclassified errors and never counts an outage as bad mail", async () => {
	for (const status of [403, 422, 503]) {
		const { posted, progress, error } = await importArchive(new Response("paused", { status }));
		assert.equal(posted.length, 2);
		assert.match(progress, /Stopped at message 2 · 1 processed/);
		assert.doesNotMatch(progress, /unreadable/);
		assert.ok(error);
	}
});

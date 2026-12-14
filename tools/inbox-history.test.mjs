// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { test } from "node:test";
import { senderHistory } from "./inbox-study/history.mjs";

const cutoff = 1000;
const sender = "person@example.test";
const sibling = "another@example.test";
const none = {
	sent: false,
	contact: false,
	clean: false,
	repeatedJunk: false,
	protect: false,
};
function prior(thread, changes = {}) {
	return {
		sender,
		thread,
		time: 500,
		signals: { authenticated: 1 },
		junk: false,
		trash: false,
		star: false,
		...changes,
	};
}
function current(changes = {}) {
	return {
		sender,
		thread: "current",
		time: 1200,
		signals: { authenticated: 1 },
		contact: false,
		...changes,
	};
}
function sentTo(recipient, time = cutoff - 1) {
	return { sent: true, time, recipients: [recipient] };
}
function check(assess, expected = {}, changes = {}) {
	assert.deepEqual(assess(current(changes)), { ...none, ...expected });
}

test("history excludes the cutoff and later arrivals, even if before this test row", () => {
	const assess = senderHistory(
		[prior("at", { time: cutoff, star: true }), prior("later", { time: cutoff + 1 })],
		[sentTo(sender, cutoff), sentTo(sender, cutoff + 1)],
		cutoff,
	);
	check(assess);
	check(senderHistory([prior("before", { time: cutoff - 1 })], [], cutoff), { clean: true });
});

test("Sent trusts only an exact recipient, case-insensitively, never a bystander", () => {
	const assess = senderHistory(
		[],
		[sentTo(sender.toUpperCase()), { from: sibling, time: 400, contact: true }],
		cutoff,
	);
	check(assess, { sent: true, protect: true });
	check(assess, {}, { sender: sibling });
	check(assess, {}, { sender: "person+other@example.test" });
});

test("saved contact status belongs to the current arrival only", () => {
	const assess = senderHistory([], [{ from: sender, time: 300, contact: true }], cutoff);
	check(assess);
	check(assess, { contact: true, protect: true }, { contact: true });
	check(assess);
});

test("unauthenticated arrivals cannot borrow positive or negative history", () => {
	const unknown = { signals: { authenticated: 0 } };
	const good = senderHistory([prior("a", { star: true })], [sentTo(sender)], cutoff);
	check(good, {}, { ...unknown, contact: true });
	const bad = senderHistory([prior("a", { junk: true }), prior("b", { junk: true })], [], cutoff);
	check(bad, {}, unknown);
});

test("unauthenticated history and other addresses on the same domain give no evidence", () => {
	const unknown = { signals: { authenticated: 0 } };
	const assess = senderHistory(
		[
			prior("a", { ...unknown, star: true }),
			prior("b", { ...unknown, junk: true }),
			prior("c", { ...unknown, junk: true }),
			prior("d", { sender: sibling, star: true }),
		],
		[],
		cutoff,
	);
	check(assess);
	check(assess, { clean: true, protect: true }, { sender: sibling });
});

test("clean history needs a star or two distinct threads including non-Trash mail to protect", () => {
	const deleted = prior("a", { trash: true });
	check(senderHistory([deleted], [], cutoff), { clean: true });
	check(senderHistory([deleted, prior("a")], [], cutoff), { clean: true });
	check(senderHistory([deleted, prior("b", { trash: true })], [], cutoff), { clean: true });
	check(senderHistory([deleted, prior("b")], [], cutoff), { clean: true, protect: true });
	check(senderHistory([prior("a", { star: true, trash: true })], [], cutoff), {
		clean: true,
		protect: true,
	});
});

test("repeated junk needs distinct threads and no conflicting clean, Sent or contact evidence", () => {
	const first = prior("a", { junk: true });
	const junk = [first, prior("b", { junk: true })];
	check(senderHistory([first, prior("a", { junk: true })], [], cutoff));
	const assess = senderHistory(junk, [], cutoff);
	check(assess, { repeatedJunk: true });
	check(assess, { contact: true, protect: true }, { contact: true });
	check(assess, { repeatedJunk: true });
	check(senderHistory(junk, [sentTo(sender)], cutoff), { sent: true, protect: true });
	check(senderHistory([...junk, prior("c", { trash: true, star: true })], [], cutoff));
});

test("assess ignores current outcome labels and keeps windows and returned values independent", () => {
	const clean = senderHistory([prior("a")], [], cutoff);
	const empty = senderHistory([], [], cutoff);
	check(clean, { clean: true }, { junk: true, star: true, trash: true, replied: true });
	check(clean, { clean: true }, { thread: "new", junk: false, star: true });
	check(empty);
	const result = clean(current());
	check(clean, { clean: true, contact: true, protect: true }, { contact: true });
	assert.deepEqual(result, { ...none, clean: true });
	check(clean, { clean: true });
	check(empty);
});

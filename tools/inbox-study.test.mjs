// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as modules from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readRanks } from "./inbox-study/ranks.mjs";

const smallRanks = fileURLToPath(new URL("./inbox-study/example-ranks.csv", import.meta.url));

const run = fileURLToPath(new URL("./inbox-study/run.mjs", import.meta.url));
const bounds = ["2025-02-01", "2025-03-01", "2025-04-01"];
const day = 86_400_000;
const t = Date.parse("2025-01-01");
const inbound = (i, thread, overrides = {}) => ({
	time: t + i * day,
	thread,
	from: "fictional@private.example",
	subject: `Sensitive subject ${thread}`,
	preview: `Private example for ${thread}`,
	junk: false,
	...overrides,
});
const sent = (i, thread) => ({ time: t + i * day, thread, sent: true });
function execute(rows, extra = "", args = []) {
	const r = spawnSync(
		process.execPath,
		["--experimental-transform-types", run, ...args, ...bounds],
		{
			input: `${rows.map((row) => JSON.stringify(row)).join("\n")}\n${extra}`,
			encoding: "utf8",
		},
	);
	assert.doesNotMatch(
		r.stdout + r.stderr,
		/fictional|private\.example|sensitive subject|private example|must-never-print/i,
	);
	return r;
}
function evaluate(rows, args = []) {
	const result = execute(rows, "", args);
	assert.equal(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	const check = (value) => {
		if (value === null) return;
		if (typeof value === "object") {
			for (const v of Object.values(value)) check(v);
			return;
		}
		assert.ok(Number.isSafeInteger(value) && value >= 0);
	};
	check(output);
	return output;
}

const options = { skip: !modules.registerHooks && "Offline study needs Node 22.15+ or 24" };
test("separates whole threads, duplicate previews, late replies, stars and Trash", options, () => {
	const r = evaluate(
		[
			inbound(1, "a"),
			inbound(1, "a"),
			sent(2, "a"),
			inbound(30, "b"),
			sent(31, "b"),
			inbound(40, "c", { trash: true }),
			inbound(45, "a"),
			inbound(47, "d", { junk: true }),
			inbound(61, "other", { subject: "Sensitive subject a", preview: "Private example for a" }),
			inbound(62, "d"),
			inbound(64, "e", { star: true }),
			inbound(66, "f"),
			sent(69, "f"),
			inbound(70, "g", { junk: true, star: true }),
			inbound(89, "h"),
			inbound(90, "after"),
		].reverse(),
	);
	assert.deepEqual(r.excluded, { sent: 3, earlierThread: 2, duplicate: 2 });
	assert.equal(r.training.replied, 1);
	assert.equal(r.training.eligible, 1);
	assert.equal(r.validation.junk, 1);
	assert.equal(r.validation.trashOutsideJunk, 1);
	assert.equal(r.test.messages, 4);
	assert.equal(r.test.eligible, 2);
	assert.equal(r.test.replied, 0);
	assert.equal(r.test.engaged, 1);
	assert.equal(r.spam.bayes, null);
	assert.equal(r.important.structural, null);
});
test("trains in memory and reports only aggregate counts for future messages", options, () => {
	const examples = Array.from({ length: 28 }, (_, i) =>
		inbound(i, `train${i}`, {
			junk: i < 7,
			star: i > 20,
			from: i < 7 ? "raffle@win.example" : "person@private.example",
			subject: i < 7 ? `Claim your lottery prize ${i}` : `Lunch on Friday ${i}`,
		}),
	);
	const rows = [
		...examples,
		inbound(33, "validate"),
		inbound(34, "validate2", { junk: true }),
		inbound(63, "new", {
			junk: true,
			from: "other@another.example",
			subject: "Claim your lottery prize now",
		}),
		inbound(64, "kept", { star: true }),
	];
	const r = evaluate(rows);
	assert.equal(r.spam.unseenJunk, 1);
	assert.equal(r.spam.bayes.junk, 1);
	assert.equal(r.spam.calibratedBayes.validation.nonJunk, 0);
	assert.equal(r.important.structural.selected, 1);
	assert.equal(r.important.conversations.selected, 1);
	assert.equal(r.important.structural.engaged, 1);
	assert.deepEqual(evaluate(rows.reverse()), r);
	const ranked = evaluate(rows, ["--domain-ranks", smallRanks]);
	assert.deepEqual(ranked.spam.either, r.spam.either);
	assert.deepEqual(ranked.important, r.important);
	assert.equal(ranked.spam.withDomainRanks.validation.nonJunk, 0);
	assert.ok(ranked.spam.withDomainRanks.test.junk >= r.spam.either.test.junk);
	assert.ok(ranked.spam.reviewWithDomainRanks.test.junk >= ranked.spam.withDomainRanks.test.junk);
});
test("rejects incomplete or malformed input without echoing it", options, () => {
	for (const result of [
		execute([], '{"must-never-print":'),
		execute([
			inbound(1, "must-never-print", { junk: undefined }),
			inbound(40, "b"),
			inbound(65, "c"),
		]),
		execute([inbound(1, "only-training")]),
	]) {
		assert.notEqual(result.status, 0);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /Evaluation failed/);
	}
});

test("loads only a local ordered domain list and rejects malformed snapshots", async () => {
	const rank = await readRanks([
		"1,ALPHA.example",
		"100000,beta.example",
		"100001,gamma.example",
		"1000000,delta.example",
	]);
	assert.deepEqual(
		["alpha", "beta", "gamma", "delta", "other"].map((name) => rank(`${name}.example`)),
		[2, 2, 1, 1, 0],
	);
	for (const lines of [
		[],
		["1,a.example", "1,b.example"],
		["2000000,private.example"],
		["1,user@private.example"],
	])
		await assert.rejects(readRanks(lines));
});

// Exercise the same Node import hooks and authentication parser as the CLI.
test(
	"delivery signals ignore mailbox verdicts and do not trust a forged receiver",
	options,
	async () => {
		const { fitBoosted } = await import("./inbox-study/boost.mjs");
		const { fitKernel } = await import("./inbox-study/kernel.mjs");
		const fixture = fileURLToPath(new URL("./inbox-study/check-delivery.mjs", import.meta.url));
		const result = spawnSync(process.execPath, ["--experimental-transform-types", fixture], {
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		const base = JSON.parse(result.stdout);
		const rows = Array.from({ length: 100 }, (_, i) => ({
			signals: { tier: i % 2 },
			junk: i % 2 === 1,
		}));
		const similar = fitKernel(rows);
		assert.equal(fitKernel(rows.slice(0, 5)), null);
		assert.ok(similar({ tier: 0 }) < 0.1);
		assert.ok(similar({ tier: 1 }) > 0.9);
		assert.equal(similar({ tier: 1 }), fitKernel(rows)({ tier: 1 }));
		assert.equal(similar({ tier: 1 }), similar({ tier: 1, star: true, trash: true, junk: true }));
		const predict = fitBoosted(rows);
		assert.equal(fitBoosted(rows.slice(0, 5)), null);
		assert.ok(predict({ tier: 0 }) < 0.1);
		assert.ok(predict({ tier: 1 }) > 0.9);
		assert.equal(predict({ tier: 1 }), fitBoosted(rows)({ tier: 1 }));
		assert.equal(predict({ tier: 1 }), predict({ tier: 1, junk: false, star: true, trash: true }));

		const record = (i, day, bad) =>
			inbound(day, `case${i}`, { junk: bad, delivery: { ...base, unranked: Number(bad) } });
		const batch = Array.from({ length: 80 }, (_, i) => record(i, i % 28, i % 2 === 0));
		batch.push(
			record(81, 35, true),
			record(82, 36, false),
			record(83, 62, true),
			record(84, 64, false),
		);
		const report = evaluate(batch).spam.delivery;
		assert.deepEqual(evaluate(batch.slice().reverse()).spam.delivery, report);
		assert.equal(report.kernel85.junk, 1);
		assert.equal(report.kernel85.nonJunk, 0);
		assert.equal(report.at50.junk, 1);
		assert.equal(report.at50.nonJunk, 0);
		assert.equal(report.calibrated.nonJunk, 0);
		const focused = batch.map((r, i) => {
			if (i < 82) return r;
			return { ...r, from: i === 82 ? "test@private.example" : "reader@private.example" };
		});
		const asContact = focused.map((r, i) => (i === 82 ? { ...r, contact: true } : r));
		const compared = evaluate([
			...asContact,
			{ ...sent(8, "reply"), recipients: ["reader@private.example"] },
		]);
		const baseline = evaluate(focused);
		const history = compared.spam.delivery.history;
		assert.equal(history.contact.junk, 1);
		assert.equal(history.sent.nonJunk, 1);
		assert.equal(history.kernel50.junk, 0);
		assert.equal(history.at50.junk, 0);
		assert.deepEqual(compared.spam.delivery.kernel50, baseline.spam.delivery.kernel50);
		assert.deepEqual(compared.important.conversations, baseline.important.conversations);
		assert.equal(compared.important.contacts.selected, compared.important.conversations.selected);
		for (const invalid of [
			{ ...sent(1, "bad"), recipients: "must-never-print" },
			{ ...sent(1, "bad"), recipients: ["must-never-print"] },
			{ ...batch[0], contact: "must-never-print" },
			{ ...batch[0], recipients: ["test@private.example"] },
		]) {
			const result = execute([...batch, invalid]);
			assert.notEqual(result.status, 0);
			assert.equal(result.stdout, "");
		}
		const changed = batch.map((r) =>
			r.time >= t + 60 * day ? { ...r, junk: !r.junk, trash: true, star: true } : r,
		);
		const swapped = evaluate(changed).spam.delivery;
		for (const cutoff of [
			"at95",
			"at80",
			"at50",
			"at25",
			"at10",
			"kernel85",
			"kernel50",
			"kernel25",
			"calibrated",
		]) {
			assert.equal(report[cutoff].junk, swapped[cutoff].nonJunk);
			assert.equal(report[cutoff].nonJunk, swapped[cutoff].junk);
		}
		for (const invalid of [
			undefined,
			{ ...base, junk: 1 },
			{ ...base, tier: "must-never-print" },
			{ ...base, urls: -1 },
		]) {
			const input = batch.map((r, i) => (i === 0 ? { ...r, delivery: invalid } : r));
			const failure = execute(input);
			assert.notEqual(failure.status, 0);
			assert.equal(failure.stdout, "");
		}
	},
);

test(
	"Important promotes personal contacts only and keeps the original ranking as a control",
	options,
	() => {
		const fixture = fileURLToPath(new URL("./inbox-study/check-delivery.mjs", import.meta.url));
		const base = JSON.parse(
			spawnSync(process.execPath, ["--experimental-transform-types", fixture], { encoding: "utf8" })
				.stdout,
		);
		const delivery = { ...base, unsubscribe: 0, list: 0, role: 0, bulk: 0, automated: 0 };
		const run = (senderSignals) =>
			evaluate([
				inbound(0, "t", { delivery }),
				inbound(39, "v", { delivery }),
				inbound(61, "one", {
					delivery,
					subject: "Can you meet for lunch?",
					preview: "Let me know if Tuesday works.",
					from: "pat@example.test",
				}),
				inbound(62, "two", {
					delivery: { ...delivery, ...senderSignals },
					subject: "Just a note",
					preview: "Here is the report.",
					star: true,
					contact: true,
				}),
			]).important;
		const r = run({});
		assert.equal(r.conversations.selected, 1);
		assert.equal(r.conversations.engaged, 0);
		assert.equal(r.contacts.selected, 1);
		assert.equal(r.contacts.engaged, 1);
		for (const flags of [
			{ authenticated: 0 },
			{ bulk: 1 },
			{ role: 1 },
			{ automated: 1 },
			{ list: 1 },
			{ unsubscribe: 1 },
		]) {
			const blocked = run(flags);
			assert.deepEqual(blocked.contacts, blocked.conversations);
		}
	},
);

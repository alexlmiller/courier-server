// SPDX-License-Identifier: AGPL-3.0-only
// Rebuild from the one published archive identified in THIRD_PARTY.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import "./node.mjs";

const { deliverySignals } = await import("../../src/account/hybrid-signals.ts");
const { ownPreview } = await import("../../src/jmap/mail.ts");
const { parseEmail } = await import("../../src/mailcore/index.ts");
const { registrableDomain } = await import("../../src/triage/model.ts");

// Use only binary features and the fraction of uppercase letters in the subject.
// No identifiers, sender spelling, language, authentication or reputation data.
const keys = [
	"role",
	"automated",
	"replyDiff",
	"replySubject",
	"bulk",
	"list",
	"click",
	"html",
	"plain",
	"punct",
	"upper",
	"hello",
	"alert",
	"promo",
	"urgent",
	"outreach",
	"optOut",
	"security",
	"pitch",
	"prize",
	"action",
	"support",
	"closing",
];
// A lure, action request or reply mismatch cannot reduce a warning.
const warning = new Set([
	"prize",
	"outreach",
	"action",
	"replyDiff",
	"alert",
	"urgent",
	"security",
	"promo",
	"pitch",
]);
const positive = keys.map((key) => warning.has(key));
const archive = readFileSync(process.argv[2]);
assert.equal(
	createHash("sha256").update(archive).digest("hex"),
	"0074fea6e653a280ba826e4a1b635687b96ec3bfd0d9294fe60e20a0d6e9f83e",
);

// Python standard library only. No archive member is extracted to disk.
const unpack = `
import base64, csv, io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    for source in ("private", "university"):
        with z.open(f"{source}/labels_{source}.csv") as stream:
            for row in csv.DictReader(io.TextIOWrapper(stream, encoding="utf-8-sig")):
                lang = row["language"].upper()
                if lang not in ("EN", "PL"):
                    continue
                label = row["classification"]
                assert label in ("ham", "spam", "phishing")
                data = z.read(f"{source}/{lang}/{row['file']}")
                print(json.dumps([label != "ham", base64.b64encode(data).decode("ascii")]))
`;
const messages = execFileSync("python3", ["-c", unpack], {
	input: archive,
	encoding: "utf8",
	maxBuffer: 32 * 1024 * 1024,
});

// Connected components keep a sender domain and repeated templates in a single fold.
const groups = new Map();
function join(row, key) {
	const previous = groups.get(key);
	if (!previous) groups.set(key, row);
	else if (previous.group !== row.group) {
		for (const member of row.group) {
			member.group = previous.group;
			member.group.add(member);
		}
	}
}
const template = (s) =>
	s
		.toLowerCase()
		.replace(/https?:\/\/\S+|\S+@\S+|\d+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
const rows = messages
	.trim()
	.split("\n")
	.map((line) => {
		const [junk, raw] = JSON.parse(line);
		const mail = parseEmail(Buffer.from(raw, "base64"));
		// Match mailSignals. Remove reply history while the parsed text is available.
		mail.preview = ownPreview(mail).slice(0, 170);
		mail.searchText = "";
		const signals = deliverySignals(mail, "", undefined, { noReceipt: true });
		const row = {
			x: [1, ...keys.map((key) => signals[key])],
			y: Number(junk),
			group: new Set(),
			fold: 0,
		};
		assert(row.x.every((v) => Number.isFinite(v) && v >= 0 && v <= 1));
		row.group.add(row);
		const domain = registrableDomain(mail.from?.[0]?.email.split("@").at(-1) ?? "");
		join(row, `d:${domain}`);
		const subject = template(mail.subject ?? "");
		const preview = template(mail.preview);
		if (subject.length >= 20) join(row, `s:${subject}`);
		if (preview.length >= 50) join(row, `p:${preview}`);
		return row;
	});
assert.equal(rows.length, 624);

function score(w, x) {
	let sum = 0;
	for (let i = 0; i < w.length; i++) sum += w[i] * x[i];
	return 1 / (1 + Math.exp(-sum));
}
function train(examples) {
	const positives = examples.filter((r) => r.y).length;
	const weights = [0.5 / (examples.length - positives), 0.5 / positives];
	const w = Array(keys.length + 1).fill(0);
	for (let epoch = 0; epoch < 500; epoch++) {
		const grad = w.map((v, i) => (i === 0 ? 0 : 0.01 * v));
		for (const { x, y } of examples) {
			const error = (score(w, x) - y) * weights[y];
			for (let j = 0; j < w.length; j++) grad[j] += error * x[j];
		}
		for (let j = 0; j < w.length; j++) {
			w[j] -= grad[j] * 0.5;
			if (positive[j - 1]) w[j] = Math.max(0, w[j]);
		}
	}
	return w.map((n) => Number(n.toFixed(6)));
}

// Keep at most 1% of training ham above the threshold, even for tied scores.
// Evaluate each fold using that fold's training cutoff only.
function threshold(examples, w) {
	const ham = examples
		.filter((r) => !r.y)
		.map((r) => score(w, r.x))
		.sort((a, b) => b - a);
	return Math.max(0.75, Math.ceil(ham[Math.floor(ham.length * 0.01)] * 1e6 + 1) / 1e6);
}

// Group assignment uses sizes only, with stable archive order for ties.
const components = [...new Set(rows.map((r) => r.group))].sort((a, b) => b.size - a.size);
const folds = Array(5).fill(0);
for (const group of components) {
	const fold = folds.indexOf(Math.min(...folds));
	folds[fold] += group.size;
	for (const row of group) row.fold = fold;
}
const metrics = folds.map((_, fold) => {
	const examples = rows.filter((r) => r.fold !== fold);
	const w = train(examples);
	const cutoff = threshold(examples, w);
	const test = rows.filter((r) => r.fold === fold);
	const flagged = test.filter((r) => score(w, r.x) >= cutoff);
	return {
		junk: test.filter((r) => r.y).length,
		ham: test.filter((r) => !r.y).length,
		caught: flagged.filter((r) => r.y).length,
		errors: flagged.filter((r) => !r.y).length,
	};
});
const model = train(rows);
const cutoff = threshold(rows, model);
console.log(JSON.stringify({ groups: components.length, cutoff, metrics }));

const [intercept, ...weights] = model;
const output = new URL("../../src/account/hybrid-starter.ts", import.meta.url);
const source = readFileSync(output, "utf8");
const fitted = [
	`export const STARTER_CUTOFF = ${cutoff};`,
	`const intercept = ${intercept};`,
	"const weights = {",
	...keys.flatMap((key, i) => (weights[i] === 0 ? [] : [`\t${key}: ${weights[i]},`])),
	"} satisfies Partial<Record<(typeof signalKeys)[number], number>>;",
	"",
].join("\n");
const pattern = /export const STARTER_CUTOFF = [\s\S]*?(?=\/\/ End fitted parameters\.)/;
assert(pattern.test(source));
const generated = source.replace(pattern, fitted);
if (process.argv[3] === "--write") writeFileSync(output, generated);
else assert.equal(source, generated, "Starter parameters are out of date");

// SPDX-License-Identifier: AGPL-3.0-only
// Offline replay of independent labels against the shipping login detector.
import { createInterface } from "node:readline";
import "../inbox-study/node.mjs";

function totals() {
	const field = () => ({
		detected: 0,
		messages: { tp: 0, fp: 0, fn: 0, tn: 0 },
		actions: { tp: 0, fp: 0, fn: 0, wrongValue: 0 },
	});
	return { code: field(), link: field() };
}

function record(counts, predicted, expected) {
	for (const key of ["code", "link"]) {
		const field = counts[key];
		const found = predicted[key];
		if (found.size) field.detected++;
		if (!expected) continue; // An unlabeled message is never a negative.

		const wanted = expected[key];
		if (found.size) field.messages[wanted.size ? "tp" : "fp"]++;
		else field.messages[wanted.size ? "fn" : "tn"]++;

		// A wrong code is a hit for message presence but both a false action
		// and a missed action. Repeated URLs in a message count only once.
		let correct = 0;
		for (const value of found) if (wanted.has(value)) correct++;
		field.actions.tp += correct;
		field.actions.fp += found.size - correct;
		field.actions.fn += wanted.size - correct;
		if (wanted.size) field.actions.wrongValue += found.size - correct;
	}
}

function withRates(counts) {
	for (const { messages, actions } of Object.values(counts)) {
		for (const m of [messages, actions]) {
			m.precision = m.tp + m.fp ? m.tp / (m.tp + m.fp) : null;
			m.recall = m.tp + m.fn ? m.tp / (m.tp + m.fn) : null;
		}
	}
	return counts;
}

function actions(code, links) {
	return { code: new Set(code === null ? [] : [code]), link: new Set(links) };
}

function readActions(value) {
	if (value === undefined) return null;
	const { code, links } = value;
	const nonempty = (s) => typeof s === "string" && s.trim().length > 0;
	if ((code !== null && !nonempty(code)) || !Array.isArray(links) || !links.every(nonempty))
		throw new Error();
	return actions(code, links);
}

function predictions({ code, links }, sureOnly) {
	const include = (match) => match.tier === "sure" || (!sureOnly && match.tier === "probable");
	return actions(
		code && include(code) ? code.code : null,
		links.filter(include).map((l) => l.url),
	);
}

async function main() {
	if (process.argv.length !== 2 || process.stdin.isTTY) throw new Error();
	const { parseEmail } = await import("../../src/mailcore/index.ts");
	const { detectLogin } = await import("../../src/triage/login.ts");
	const sure = totals();
	const anyTier = totals();
	const paired = { rows: 0, labeled: 0, previous: totals(), sure: totals() };
	let rows = 0;
	let labeled = 0;
	for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
		if (!line.trim()) continue;
		const row = JSON.parse(line);
		if (typeof row.rawBase64 !== "string" || !row.rawBase64) throw new Error();
		const raw = Buffer.from(row.rawBase64, "base64");
		if (raw.toString("base64") !== row.rawBase64) throw new Error();
		const parsed = parseEmail(raw);
		// Trust the supplied delivery result, never Authentication-Results copied from mail.
		const authFrom = row.authFrom === null ? null : row.authFrom.toLowerCase();
		if (
			authFrom !== null &&
			(!authFrom.includes("@") ||
				parsed.from?.length !== 1 ||
				parsed.from[0].email.toLowerCase() !== authFrom)
		)
			throw new Error();
		const label = readActions(row.label);
		const previous = readActions(row.previous);
		const detection = detectLogin(parsed, { authFrom, raw });
		const current = predictions(detection, true);
		rows++;
		if (label) labeled++;
		record(sure, current, label);
		record(anyTier, predictions(detection, false), label);
		if (previous) {
			paired.rows++;
			if (label) paired.labeled++;
			record(paired.previous, previous, label);
			record(paired.sure, current, label);
		}
	}
	if (!rows) throw new Error();
	const report = {
		rows,
		labeled,
		unlabeled: rows - labeled,
		sure: withRates(sure),
		anyTier: withRates(anyTier),
		paired: paired.rows
			? {
					rows: paired.rows,
					labeled: paired.labeled,
					previous: withRates(paired.previous),
					sure: withRates(paired.sure),
				}
			: null,
	};
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

// JSON and MIME parse errors can include private input. Never print them or partial reports.
main().catch(() => {
	process.stderr.write("Login evaluation failed. Check the Node version and input format.\n");
	process.exitCode = 1;
});

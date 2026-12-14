// SPDX-License-Identifier: AGPL-3.0-only
// Usage and input format: docs/development.md#offline-inbox-evaluation.

import { createReadStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

import { readRanks } from "./ranks.mjs";

import "./node.mjs";

async function main() {
	const args = process.argv.slice(2);
	const ranksPath = args[0] === "--domain-ranks" ? args.splice(0, 2)[1] : undefined;
	const bounds = args.map((s) => Date.parse(s));
	if (bounds.length !== 3 || bounds.some((x) => !Number.isFinite(x)) || process.stdin.isTTY)
		throw new Error();
	const { evaluateInbox } = await import("./evaluate.mjs");
	const synthetic = JSON.parse(
		readFileSync(new URL("../../test/cold-start.json", import.meta.url), "utf8"),
	);
	const ranks =
		ranksPath === undefined
			? null
			: await readRanks(
					createInterface({ input: createReadStream(ranksPath), crlfDelay: Infinity }),
				);
	const rows = [];
	for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
		if (line.trim()) rows.push(JSON.parse(line));
	}
	if (!rows.length) throw new Error();
	const report = evaluateInbox(rows, synthetic, bounds, ranks);
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

// Error objects can contain the offending line of input.
main().catch(() => {
	process.stderr.write(
		"Evaluation failed. Check the Node version, cutoffs, ranking file and input format.\n",
	);
	process.exitCode = 1;
});

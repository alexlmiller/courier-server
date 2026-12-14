// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import ts from "typescript";

// Count the same append-only literal the Worker runs, without executing Worker code in the installer.
export function schemaVersion() {
	const source = readFileSync(new URL("../../src/account/migrations.ts", import.meta.url), "utf8");
	const file = ts.createSourceFile("migrations.ts", source, ts.ScriptTarget.Latest);
	const initializer = file.statements
		.filter(ts.isVariableStatement)
		.flatMap((s) => s.declarationList.declarations)
		.find((d) => ts.isIdentifier(d.name) && d.name.text === "MIGRATIONS")?.initializer;
	if (
		!initializer ||
		!ts.isArrayLiteralExpression(initializer) ||
		!initializer.elements.length ||
		initializer.elements.some((e) => ts.isSpreadElement(e) || ts.isOmittedExpression(e))
	)
		throw new Error("Cannot determine the mailbox schema version.");
	return initializer.elements.length;
}

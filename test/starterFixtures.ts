// SPDX-License-Identifier: AGPL-3.0-only
// A deliberately configured account for regression tests of custom choices and routing.
import type { SplitDef } from "../src/triage/splits";
import { starterPresets, starterSplits } from "../src/triage/splits";

function category(id: string, name: string, slug: string): SplitDef {
	return {
		id,
		name,
		kind: "category",
		rule: `category:${slug}`,
		onlyHere: true,
		mac: "tab",
		iPhone: "stack",
		rollups: [],
		protectFromRouting: true,
	};
}
export const configuredSplits: SplitDef[] = [
	...starterSplits().filter((s) => s.kind === "attention"),
	{ ...category("admin", "Admin", "admin"), overrides: { always: "list:portfolio.second.test" } },
	category("dev", "Dev", "dev"),
	...starterPresets().map((s) => ({ ...s, rollups: [] })),
	{ ...category("pitches", "Pitches", "pitch"), allowActionRequired: false },
	{
		...category("newsletters", "Newsletters", "newsletter"),
		mac: "hidden",
		iPhone: "hidden",
		description: "Recurring editorial writing",
		protectFromRouting: false,
		defaultImportance: "low",
	},
];
export const configuredSettings = {
	splits: { key: "server.splits", value: configuredSplits },
	consent: { key: "server.hostedProcessing", value: true },
};

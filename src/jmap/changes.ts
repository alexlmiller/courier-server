// SPDX-License-Identifier: AGPL-3.0-only
import type { DataType, Store } from "../account/store";
import { type Args, MethodError } from "./protocol";

export interface ChangesResult {
	oldState: string;
	newState: string;
	hasMoreChanges: boolean;
	created: string[];
	updated: string[];
	destroyed: string[];
}

/** Most ids one `/changes` call returns. */
const MAX_CHANGES = 5000;

/** Generic `/changes` over the shared change log (RFC 8620 section 5.2). */
export function changesFor(store: Store, type: DataType, args: Args): ChangesResult {
	if (typeof args.sinceState !== "string") throw new MethodError("invalidArguments", "sinceState");
	const m = args.maxChanges;
	if (
		m !== undefined &&
		m !== null &&
		(typeof m !== "number" || !Number.isSafeInteger(m) || m <= 0)
	)
		throw new MethodError("invalidArguments", "maxChanges");
	const since = store.parseState(args.sinceState);
	// A state this server never issued (from the future) can't be calculated either.
	if (since === null || store.changesLost(type, since) || since > store.issuedSeq()) {
		throw new MethodError("cannotCalculateChanges");
	}
	const maxChanges = typeof m === "number" ? Math.min(m, MAX_CHANGES) : MAX_CHANGES;
	// Read a bounded window: an id can appear many times, so allow several rows per id. Stopping
	// at any row is a seq boundary, so a full window just means more changes follow.
	const window = maxChanges * 4;
	const rows = store.all<{ seq: number; id: string; op: string }>(
		"SELECT seq, id, op FROM changes WHERE type = ? AND seq > ? ORDER BY seq LIMIT ?",
		type,
		since,
		window,
	);

	// First and last op per id inside the window decide how it is reported.
	const first = new Map<string, string>();
	const last = new Map<string, string>();
	let newSeq = since;
	let hasMore = false;
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i] as { seq: number; id: string; op: string };
		if (!first.has(row.id) && first.size >= maxChanges) {
			hasMore = true;
			break;
		}
		if (!first.has(row.id)) first.set(row.id, row.op);
		last.set(row.id, row.op);
		// Only stop on a seq boundary: rows are unique per seq, so every row is one.
		newSeq = row.seq;
	}
	if (!hasMore && rows.length === window) hasMore = true;

	const created: string[] = [];
	const updated: string[] = [];
	const destroyed: string[] = [];
	for (const [id, firstOp] of first) {
		const lastOp = last.get(id);
		if (firstOp === "c") {
			if (lastOp !== "d") created.push(id);
		} else if (lastOp === "d") {
			destroyed.push(id);
		} else {
			updated.push(id);
		}
	}
	return {
		oldState: args.sinceState as string,
		newState: `${store.epoch()}-${hasMore ? newSeq : Math.max(newSeq, store.maxSeq(type))}`,
		hasMoreChanges: hasMore,
		created,
		updated,
		destroyed,
	};
}

/** `ifInState` check for `/set` (RFC 8620 section 5.3). */
export function checkIfInState(store: Store, type: DataType, args: Args): void {
	const want = args.ifInState;
	if (want === undefined || want === null) return;
	if (typeof want !== "string") throw new MethodError("invalidArguments", "ifInState");
	if (want !== store.state(type)) throw new MethodError("stateMismatch");
}

// SPDX-License-Identifier: AGPL-3.0-only
// Marks the sync rules that read or write a calendar as due (docs/extensions/calendar.md "Sync
// rules"). Kept apart from sync-rules.ts so the DAV handler can call it without a cycle.
import type { Store } from "../account/store";

export const RULE_PROP = "X-COURIER-SYNC-RULE";
export const OCC_PROP = "X-COURIER-SYNC-OCC";
export const EVENT_TYPE_PROP = "X-GOOGLE-EVENT-TYPE";
export const COLOR_PROP = "X-GOOGLE-COLOR-ID";
/** The uid of every copy, which is also its Google event id (base32hex characters only). */
export const COPY_UID = /^cs[0-9a-f]{40}$/;

/** How long changes to one calendar are gathered before its rules run. */
export const APPLY_DELAY_MS = 3000;

/** The rule whose own writes are in progress: it isn't marked due by them. */
let applying: string | null = null;

export function whileApplying<T>(ruleId: string, fn: () => T): T {
	const before = applying;
	applying = ruleId;
	try {
		return fn();
	} finally {
		applying = before;
	}
}

/** Queues job `cal-sync-apply` for a rule unless one is already waiting. Call inside a tx. */
export function scheduleRule(store: Store, ruleId: string, dueAt: number): void {
	const row = store.one<{ apply_due: number | null }>(
		"SELECT apply_due FROM cal_sync_rule WHERE id = ? AND state = 'on'",
		ruleId,
	);
	if (!row || row.apply_due !== null) return;
	store.run("UPDATE cal_sync_rule SET apply_due = ? WHERE id = ?", dueAt, ruleId);
	store.enqueueJob("cal-sync-apply", dueAt, { ruleId });
	// The daily full check of every rule runs while rules exist.
	if (!store.one("SELECT 1 FROM job WHERE kind = 'cal-sync-check' AND state = 'pending'"))
		store.enqueueJob("cal-sync-check", nextCheck(dueAt));
}

/** The next 09:00 UTC, a quiet hour in the Americas. */
export function nextCheck(now: number): number {
	const day = 86_400_000;
	const at = Math.floor(now / day) * day + 9 * 3_600_000;
	return at > now ? at : at + day;
}

/** An object of calendar `collectionId` changed: its rules run shortly. Call inside a tx. */
export function touchSyncRules(store: Store, collectionId: string, now: number): void {
	const rules = store.all<{ id: string }>(
		"SELECT id FROM cal_sync_rule WHERE state = 'on' AND apply_due IS NULL AND (source_id = ? OR dest_id = ?)",
		collectionId,
		collectionId,
	);
	for (const r of rules) if (r.id !== applying) scheduleRule(store, r.id, now + APPLY_DELAY_MS);
}

/** A calendar is gone: its rules go with it. Copies on the other calendar stay. Call inside a tx. */
export function forgetCalendar(store: Store, collectionId: string): void {
	const rules = store.all<{ id: string }>(
		"SELECT id FROM cal_sync_rule WHERE source_id = ? OR dest_id = ?",
		collectionId,
		collectionId,
	);
	for (const r of rules) {
		store.run("DELETE FROM cal_sync_copy WHERE rule_id = ?", r.id);
		store.run("DELETE FROM cal_sync_log WHERE rule_id = ?", r.id);
		store.run("DELETE FROM cal_sync_rule WHERE id = ?", r.id);
	}
}

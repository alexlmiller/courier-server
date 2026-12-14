// SPDX-License-Identifier: AGPL-3.0-only
// Guest messages a write holds or skips (docs/extensions/calendar.md "Guest messages").
import type { Store } from "../account/store";
import { newId } from "../util/ids";
import {
	ITIP_BATCH,
	type ItipMessage,
	scheduleDelete,
	schedulePut,
	TooManyAttendees,
} from "./scheduling";

/** How long a held write waits after the last held write of its event. */
export const GUEST_HOLD_MS = 10_000;
/** The longest an event's messages wait, however many held writes follow the first. */
export const GUEST_HOLD_MAX_MS = 60_000;

export type SendMode = "now" | "none" | "hold";

/** The `Schedule-Send` request header. Anything unknown is `now`, the standard behavior. */
export function sendMode(header: string | undefined): SendMode {
	const v = header?.trim().toLowerCase();
	return v === "none" || v === "hold" ? v : "now";
}

type HoldRow = {
	uid: string;
	/** The event before the first held write. NULL when that write created it. */
	base: string | null;
	/** 0 when an attendee's held DELETE carried `Schedule-Reply: F`. */
	reply: number;
	send_at: number;
	created_at: number;
};

export function holdFor(store: Store, uid: string): HoldRow | undefined {
	return store.one<HoldRow>("SELECT * FROM itip_hold WHERE uid = ?", uid);
}

/**
 * Starts or extends the hold of one event. `base` is the stored event before this write, used
 * only when no hold exists yet. Call inside a tx.
 */
export function hold(
	store: Store,
	uid: string,
	base: string | null,
	now: number,
	reply = true,
): void {
	const row = holdFor(store, uid);
	if (row) {
		const sendAt = Math.min(now + GUEST_HOLD_MS, row.created_at + GUEST_HOLD_MAX_MS);
		store.run(
			"UPDATE itip_hold SET send_at = ?, reply = ? WHERE uid = ?",
			sendAt,
			reply ? 1 : 0,
			uid,
		);
		return;
	}
	store.run(
		"INSERT INTO itip_hold (uid, base, reply, send_at, created_at) VALUES (?, ?, ?, ?, ?)",
		uid,
		base,
		reply ? 1 : 0,
		now + GUEST_HOLD_MS,
		now,
	);
	store.enqueueJob("itip-hold", now + GUEST_HOLD_MS, { uid });
}

/** Ends the hold of one event without sending. Call inside a tx. */
export function dropHold(store: Store, uid: string): void {
	store.run("DELETE FROM itip_hold WHERE uid = ?", uid);
}

/**
 * Records outgoing iTIP messages for the AccountDO to deliver as mail. `held` records them
 * without a job, for the owner to release. Call inside a tx.
 */
export function queueItip(
	store: Store,
	messages: ItipMessage[],
	now: number,
	held: string | null = null,
): void {
	for (const m of messages)
		for (let i = 0; i < m.recipients.length; i += ITIP_BATCH) {
			const id = newId("i");
			store.run(
				"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, summary, partstat, ics, state, detail, created_at) VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				m.method,
				m.uid,
				m.from,
				JSON.stringify(m.recipients.slice(i, i + ITIP_BATCH)),
				m.summary,
				m.partstat,
				m.ics,
				held === null ? "pending" : "held",
				held,
				now,
			);
			if (held === null) store.enqueueJob("itip", now, { id });
		}
}

/** The messages for the difference between a hold's recorded event and the stored one. */
function difference(store: Store, row: HoldRow, mine: Set<string>, now: number): ItipMessage[] {
	const current = store.one<{ data: string }>(
		"SELECT o.data FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar' AND c.feed_id IS NULL AND o.uid = ? ORDER BY o.id LIMIT 1",
		row.uid,
	);
	try {
		if (current) return schedulePut(row.base, current.data, mine, now).messages;
		return row.base === null ? [] : scheduleDelete(row.base, mine, now, row.reply !== 0);
	} catch (e) {
		// The PUT that stored it was already checked: only a changed send-as list gets here.
		if (e instanceof TooManyAttendees) return [];
		throw e;
	}
}

/**
 * Job `itip-hold`: sends what a held event's guests should now hear, or waits again when a later
 * held write moved the time. Returns the time to run again, or null when done.
 */
export function runHold(store: Store, uid: string, mine: Set<string>, now: number): number | null {
	const row = holdFor(store, uid);
	if (!row) return null;
	if (row.send_at > now) return row.send_at;
	store.tx(() => {
		queueItip(store, difference(store, row, mine, now), now);
		dropHold(store, uid);
	});
	return null;
}

/** After a restore: every hold becomes messages the owner releases. Call inside a tx. */
export function holdAll(store: Store, mine: Set<string>, now: number, detail: string): void {
	for (const row of store.all<HoldRow>("SELECT * FROM itip_hold ORDER BY uid")) {
		queueItip(store, difference(store, row, mine, now), now, detail);
		dropHold(store, row.uid);
	}
}

// SPDX-License-Identifier: AGPL-3.0-only
// Snooze (docs/extensions/snooze.md): a thread leaves the Inbox until a time, or until a reply.
import type { Store } from "../account/store";
import { recordSnoozeSignals } from "../triage/signals";
import { newId } from "../util/ids";
import { mailboxByRole, updateEmail } from "./mail";
import { deleteObject, findObjects, readObject, type TypeDef } from "./objects";
import type { SubmissionContext } from "./submission";

/** Finds or creates the Snoozed mailbox. */
export function snoozedMailbox(store: Store): string {
	const existing = mailboxByRole(store, "snoozed");
	if (existing) return existing;
	const id = newId("m");
	store.run(
		"INSERT INTO mailbox (id, name, role, sort_order) VALUES (?, 'Snoozed', 'snoozed', 7)",
		id,
	);
	store.change("Mailbox", id, "c");
	return id;
}

/** Moves the thread's emails from `from` to `to`, keeping their other mailboxes. */
function move(store: Store, threadId: string, from: string, to: string): void {
	const emails = store.all<{ id: string }>(
		`SELECT e.id FROM email e JOIN email_mailbox m ON m.email_id = e.id
		 WHERE e.thread_id = ? AND m.mailbox_id = ?`,
		threadId,
		from,
	);
	for (const { id } of emails)
		updateEmail(store, id, { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true });
}

/** Returns a snoozed thread to the Inbox and ends the snooze. */
export function returnThread(store: Store, snoozeId: string): void {
	const snooze = readObject(store, "Snooze", snoozeId);
	if (!snooze) return;
	const inbox = mailboxByRole(store, "inbox");
	const snoozed = mailboxByRole(store, "snoozed");
	if (inbox && snoozed) move(store, snooze.threadId as string, snoozed, inbox);
	deleteObject(store, "Snooze", snoozeId);
}

/** Ingest hook: a new message in a snoozed thread returns it, unless returnOnReply is false. */
export function onNewMessage(store: Store, threadId: string): void {
	for (const s of findObjects(store, "Snooze", "threadId", threadId))
		if (s.returnOnReply !== false) returnThread(store, s.id as string);
}

function schedule(ctx: SubmissionContext, snoozeId: string, until: string): void {
	ctx.store.enqueueJob("unsnooze", Date.parse(until), { snoozeId, until });
	ctx.scheduled();
}

export const SNOOZE: TypeDef = {
	name: "Snooze",
	properties: {
		threadId: { type: "Id", required: true, immutable: true },
		until: { type: "UTCDate", required: true },
		returnOnReply: { type: "boolean", default: true },
		/** Nothing of the thread was in the Inbox at create: the return is a reminder. */
		reminder: { type: "boolean", serverSet: true },
		/** Explicit follow-up reminder ("Remind me if no reply"): skips negative triage snooze signal. */
		followUp: { type: "boolean", default: false },
	},
	unique: "threadId",
	beforeCreate: (ctx, obj) => {
		if (!ctx.store.one("SELECT 1 AS x FROM thread WHERE id = ?", obj.threadId as string))
			return { type: "invalidProperties", properties: ["threadId"] };
		if (Date.parse(obj.until as string) <= Date.now())
			return { type: "invalidProperties", properties: ["until"], description: "in the past" };
		const inbox = mailboxByRole(ctx.store, "inbox");
		obj.reminder = !(
			inbox &&
			ctx.store.one(
				`SELECT 1 AS x FROM email e JOIN email_mailbox m ON m.email_id = e.id
				 WHERE e.thread_id = ? AND m.mailbox_id = ? LIMIT 1`,
				obj.threadId as string,
				inbox,
			)
		);
		return null;
	},
	afterCreate: (ctx, obj) => {
		// A reminder moves nothing and isn't the owner putting mail off, so it teaches triage
		// nothing.
		if (obj.reminder) {
			schedule(ctx as SubmissionContext, obj.id as string, obj.until as string);
			return;
		}
		if (obj.followUp !== true)
			recordSnoozeSignals(ctx.store, obj.threadId as string, obj.until as string);
		const inbox = mailboxByRole(ctx.store, "inbox");
		if (inbox) move(ctx.store, obj.threadId as string, inbox, snoozedMailbox(ctx.store));
		schedule(ctx as SubmissionContext, obj.id as string, obj.until as string);
	},
	beforeUpdate: (_ctx, _obj, patch) =>
		patch.until !== undefined && Date.parse(patch.until as string) <= Date.now()
			? { type: "invalidProperties", properties: ["until"], description: "in the past" }
			: null,
	afterUpdate: (ctx, obj, before) => {
		if (obj.until !== before.until)
			schedule(ctx as SubmissionContext, obj.id as string, obj.until as string);
	},
	afterDestroy: (ctx, obj) => {
		const inbox = mailboxByRole(ctx.store, "inbox");
		const snoozed = mailboxByRole(ctx.store, "snoozed");
		if (inbox && snoozed) move(ctx.store, obj.threadId as string, snoozed, inbox);
	},
};

/** Job `unsnooze`: runs at `until`. A stale job (the snooze moved or ended) does nothing. */
export function runUnsnooze(store: Store, payload: { snoozeId: string; until: string }): void {
	const snooze = readObject(store, "Snooze", payload.snoozeId);
	if (!snooze || snooze.until !== payload.until) return;
	store.tx(() => {
		returnThread(store, payload.snoozeId);
		// A timed return counts as new mail: alert for the thread's latest message.
		const latest = store.one<{ id: string }>(
			"SELECT id FROM email WHERE thread_id = ? ORDER BY received_at DESC LIMIT 1",
			snooze.threadId as string,
		);
		// A reminder had nothing to move back: its newest message goes to the Inbox.
		const inbox = mailboxByRole(store, "inbox");
		if (snooze.reminder === true && latest && inbox)
			updateEmail(store, latest.id, { [`mailboxIds/${inbox}`]: true });
		if (latest) store.enqueueJob("alert", Date.now(), { emailId: latest.id, kind: "snooze" });
	});
}

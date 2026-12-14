// SPDX-License-Identifier: AGPL-3.0-only
// ThreadNote (docs/extensions/thread-notes.md), built concretely first.
import { newId } from "../util/ids";
import { changesFor, checkIfInState } from "./changes";
import type { MailContext } from "./mail";
import {
	type Args,
	getIds,
	MethodError,
	pagedQuery,
	queryArgs,
	resultMap,
	type SetError,
} from "./protocol";

export const MAX_NOTE_BYTES = 65536;

type NoteRow = {
	id: string;
	thread_id: string;
	anchor_email_ids: string;
	body: string;
	created: number;
	updated: number;
};

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function noteObject(row: NoteRow): Args {
	return {
		id: row.id,
		threadId: row.thread_id,
		anchorEmailIds: JSON.parse(row.anchor_email_ids),
		body: row.body,
		created: iso(row.created),
		updated: iso(row.updated),
	};
}

export function noteGet(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const wanted = getIds(args, (limit) =>
		store
			.all<{ id: string }>("SELECT id FROM x_thread_note ORDER BY rowid LIMIT ?", limit)
			.map((r) => r.id),
	);
	const list: Args[] = [];
	const notFound: string[] = [];
	for (const id of wanted) {
		const row = store.one<NoteRow>("SELECT * FROM x_thread_note WHERE id = ?", id);
		if (row) list.push(noteObject(row));
		else notFound.push(id);
	}
	return { accountId: store.accountId, state: store.state("ThreadNote"), list, notFound };
}

export function noteChanges(ctx: MailContext, args: Args): Args {
	return { accountId: ctx.store.accountId, ...changesFor(ctx.store, "ThreadNote", args) };
}

export function noteQuery(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const { filter, sorts } = queryArgs(args, ["threadId"], ["updated", "created"]);
	if ("threadId" in filter && typeof filter.threadId !== "string")
		throw new MethodError("invalidArguments", "filter threadId");
	// Newest update first without a sort; a Comparator is ascending unless it says otherwise.
	// Every comparator applies, in order (property names are the column names).
	const order = sorts.length
		? sorts.map((c) => `${c.property} ${c.isAscending ? "ASC" : "DESC"}`).join(", ")
		: "updated DESC";
	const byThread = typeof filter.threadId === "string";
	const cond = byThread ? "WHERE thread_id = ?" : "";
	const params = byThread ? [filter.threadId as string] : [];
	const page = pagedQuery(
		args,
		() =>
			store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM x_thread_note ${cond}`, ...params)?.n ??
			0,
		(limit, offset) =>
			store
				.all<{ id: string }>(
					`SELECT id FROM x_thread_note ${cond} ORDER BY ${order}, id LIMIT ? OFFSET ?`,
					...params,
					limit,
					offset,
				)
				.map((r) => r.id),
	);
	return {
		accountId: store.accountId,
		queryState: store.state("ThreadNote"),
		canCalculateChanges: false,
		...page,
	};
}

export function noteQueryChanges(): Args {
	throw new MethodError("cannotCalculateChanges");
}

function threadEmailIds(ctx: MailContext, threadId: string): string[] {
	return ctx.store
		.all<{ id: string }>("SELECT id FROM email WHERE thread_id = ? ORDER BY received_at", threadId)
		.map((r) => r.id);
}

function bodyOk(body: unknown): body is string {
	return typeof body === "string" && new TextEncoder().encode(body).length <= MAX_NOTE_BYTES;
}

export function noteSet(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	checkIfInState(store, "ThreadNote", args);
	const oldState = store.state("ThreadNote");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const updated: Args = resultMap();
	const notUpdated: Record<string, SetError> = resultMap();
	const destroyed: string[] = [];
	const notDestroyed: Record<string, SetError> = resultMap();
	const now = Date.now();
	store.tx(() => {
		for (const [cid, v] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
			// Only threadId and body are client-set; anything else is unknown or server-set.
			const bad = Object.keys(v ?? {}).filter((k) => k !== "threadId" && k !== "body");
			if (!v || typeof v !== "object" || bad.length) {
				notCreated[cid] = { type: "invalidProperties", properties: bad };
				continue;
			}
			if (
				typeof v.threadId !== "string" ||
				!store.one("SELECT 1 AS x FROM thread WHERE id = ?", v.threadId)
			) {
				notCreated[cid] = { type: "invalidProperties", properties: ["threadId"] };
				continue;
			}
			if (!bodyOk(v.body)) {
				notCreated[cid] = { type: "invalidProperties", properties: ["body"] };
				continue;
			}
			const id = newId("n");
			const anchors = threadEmailIds(ctx, v.threadId);
			store.run(
				"INSERT INTO x_thread_note (id, thread_id, anchor_email_ids, body, created, updated) VALUES (?, ?, ?, ?, ?, ?)",
				id,
				v.threadId,
				JSON.stringify(anchors),
				v.body,
				now,
				now,
			);
			store.change("ThreadNote", id, "c");
			created[cid] = { id, anchorEmailIds: anchors, created: iso(now), updated: iso(now) };
		}
		for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
			const row = store.one<NoteRow>("SELECT * FROM x_thread_note WHERE id = ?", id);
			if (!row) {
				notUpdated[id] = { type: "notFound" };
				continue;
			}
			const bad = Object.keys(patch).filter((k) => k !== "body");
			if (bad.length || !bodyOk(patch.body)) {
				notUpdated[id] = { type: "invalidProperties", properties: bad.length ? bad : ["body"] };
				continue;
			}
			const anchors = threadEmailIds(ctx, row.thread_id);
			store.run(
				"UPDATE x_thread_note SET body = ?, anchor_email_ids = ?, updated = ? WHERE id = ?",
				patch.body,
				JSON.stringify(anchors.length ? anchors : JSON.parse(row.anchor_email_ids)),
				now,
				id,
			);
			store.change("ThreadNote", id, "u");
			updated[id] = { updated: iso(now) };
		}
		for (const id of (args.destroy ?? []) as string[]) {
			if (!store.one("SELECT 1 AS x FROM x_thread_note WHERE id = ?", id)) {
				notDestroyed[id] = { type: "notFound" };
				continue;
			}
			store.run("DELETE FROM x_thread_note WHERE id = ?", id);
			const seq = store.change("ThreadNote", id, "d");
			store.tombstone("ThreadNote", id, null, seq);
			destroyed.push(id);
		}
	});
	return {
		accountId: store.accountId,
		oldState,
		newState: store.state("ThreadNote"),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
}

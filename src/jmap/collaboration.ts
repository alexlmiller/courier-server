// SPDX-License-Identifier: AGPL-3.0-only
// Shared comments are deliberately separate from private ThreadNote and from MIME.
import { z } from "zod";
import type { Store } from "../account/store";
import { resurfaceThread, seenByAnyone } from "../household/member-state";
import { newId } from "../util/ids";
import { checkIfInState } from "./changes";
import type { MailContext } from "./mail";
import { type Args, MethodError, setOwn } from "./protocol";

const note = z.strictObject({
	threadId: z.string().min(1).max(255),
	clientId: z.uuid(),
	body: z
		.string()
		.trim()
		.min(1)
		.refine((s) => new TextEncoder().encode(s).length <= 4096),
	mentions: z.array(z.string().max(40)).max(16).default([]),
});

function access(store: Store) {
	const author = store.actor;
	const members = store.policy.members;
	const memberId = author?.split(":")[1];
	if (!store.policy.shared || !author || !members || !memberId || !members.includes(memberId))
		throw new MethodError("forbidden");
	return { author, memberId, members, canPost: !!store.policy.canPost };
}

type Note = { id: string; author: string; body: string; mentions: string; at: number };
function newest(store: Store, threadId: string) {
	return store.one<{ id: string; received_at: number }>(
		"SELECT id,received_at FROM email WHERE thread_id=? ORDER BY received_at DESC,id DESC LIMIT 1",
		threadId,
	);
}

export function collaborationGet({ store }: MailContext, args: Args): Args {
	const { memberId, members, canPost } = access(store);
	if (!Array.isArray(args.ids) || args.ids.some((id) => typeof id !== "string"))
		throw new MethodError("invalidArguments", "ids required");
	if (args.ids.length > 100) throw new MethodError("requestTooLarge");
	const before = args.before;
	if (before != null && (typeof before !== "string" || args.ids.length !== 1))
		throw new MethodError("invalidArguments", "before needs a single thread");
	const list: Args[] = [],
		notFound: string[] = [];
	for (const id of new Set<string>(args.ids)) {
		if (!newest(store, id)) {
			notFound.push(id);
			continue;
		}
		const inbound = store.one<{ id: string; received_at: number }>(
			`SELECT e.id,e.received_at FROM email e JOIN email_mailbox m ON m.email_id=e.id
			 JOIN mailbox b ON b.id=m.mailbox_id AND b.role='inbox'
			 WHERE e.thread_id=? ORDER BY e.received_at DESC,e.id DESC LIMIT 1`,
			id,
		);
		const latestMentionId =
			store.one<{ note_id: string }>(
				"SELECT note_id FROM shared_mention WHERE thread_id=? AND member=?",
				id,
				memberId,
			)?.note_id ?? null;
		const notes = store.all<Note>(
			`SELECT id,author,body,mentions,at FROM shared_note WHERE thread_id=?
			 AND (? IS NULL OR seq < (SELECT seq FROM shared_note WHERE thread_id=? AND id=?))
			 ORDER BY seq DESC LIMIT 21`,
			id,
			before ?? null,
			id,
			before ?? null,
		);
		// The job that records acceptance runs as the server. Credit the submitter instead.
		const replyBy =
			store.one<{ actor: string }>(
				`SELECT a.actor FROM outbox o JOIN household_activity a ON a.item=o.id
			 AND a.kind='EmailSubmission' AND a.op='c'
			 WHERE o.thread_id=? AND o.state='accepted' AND o.created_at>=?
			 ORDER BY o.created_at DESC LIMIT 1`,
				id,
				inbound?.received_at ?? 0,
			)?.actor ?? null;
		const draftBy =
			store.one<{ actor: string }>(
				`SELECT a.actor FROM email e JOIN email_keyword k ON k.email_id=e.id AND k.keyword='$draft'
			 JOIN household_activity a ON a.item=e.id AND a.kind='Email' AND a.op='c'
			 WHERE e.thread_id=? ORDER BY a.seq DESC LIMIT 1`,
				id,
			)?.actor ?? null;
		list.push({
			id,
			unseenByAnyone: !!inbound && !seenByAnyone(store, inbound.id),
			needsYou: !!latestMentionId,
			latestMentionId,
			replyBy,
			draftBy,
			hasOlderNotes: notes.length > 20,
			notes: notes
				.slice(0, 20)
				.reverse()
				.map((n) => ({ ...n, mentions: JSON.parse(n.mentions) })),
		});
	}
	return {
		accountId: store.accountId,
		memberId,
		members,
		canPost,
		state: store.state("Email"),
		list,
		notFound,
	};
}

export function collaborationSet({ store }: MailContext, args: Args): Args {
	const { author, members, canPost } = access(store);
	if (!canPost) throw new MethodError("forbidden");
	if (args.update != null || args.destroy != null)
		throw new MethodError("invalidArguments", "notes are append-only");
	const entries = Object.entries(args.create ?? {});
	if (entries.length > 20) throw new MethodError("requestTooLarge");
	return store.tx(() => {
		checkIfInState(store, "Email", args);
		const oldState = store.state("Email");
		const created: Args = {},
			notCreated: Args = {};
		for (const [cid, input] of entries) {
			const parsed = note.safeParse(input);
			if (!parsed.success) {
				setOwn(notCreated, cid, { type: "invalidProperties" });
				continue;
			}
			const { threadId, clientId, body, mentions } = parsed.data;
			const target = newest(store, threadId);
			if (!target) {
				setOwn(notCreated, cid, { type: "notFound" });
				continue;
			}
			const encoded = JSON.stringify(mentions);
			const previous = store.one<{ id: string; thread_id: string; body: string; mentions: string }>(
				"SELECT id,thread_id,body,mentions FROM shared_note WHERE author=? AND client_id=?",
				author,
				clientId,
			);
			if (previous) {
				// A lost response must never reawaken a mention the recipient already dismissed.
				if (
					previous.thread_id === threadId &&
					previous.body === body &&
					previous.mentions === encoded
				)
					setOwn(created, cid, { id: previous.id });
				else setOwn(notCreated, cid, { type: "invalidProperties", properties: ["clientId"] });
				continue;
			}
			if (
				mentions.some((m) => !members.includes(m)) ||
				new Set(mentions).size !== mentions.length
			) {
				setOwn(notCreated, cid, { type: "invalidProperties", properties: ["mentions"] });
				continue;
			}
			const id = newId("n");
			store.run(
				"INSERT INTO shared_note(id,thread_id,author,client_id,body,mentions,at) VALUES(?,?,?,?,?,?,?)",
				id,
				threadId,
				author,
				clientId,
				body,
				encoded,
				Date.now(),
			);
			for (const member of mentions) {
				store.run(
					"INSERT OR REPLACE INTO shared_mention(thread_id,member,note_id) VALUES (?,?,?)",
					threadId,
					member,
					id,
				);
				resurfaceThread(store, threadId, member);
			}
			store.change("Collaboration", threadId, "u");
			store.personalChange("Email", target.id);
			setOwn(created, cid, { id });
		}
		return {
			accountId: store.accountId,
			oldState,
			newState: store.state("Email"),
			created,
			notCreated,
		};
	});
}

// SPDX-License-Identifier: AGPL-3.0-only

import { env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { ACTIVITY, multiRequest } from "../src/household/shared";
import { acceptMessage } from "../src/ingest/accept";
import {
	type Args,
	CAP_COLLABORATION,
	CAP_CORE,
	CAP_MAIL,
	type Invocation,
} from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { required } from "../src/util/required";

async function setup() {
	const dir = directory(env);
	const login = async (person: string) => {
		const member = await dir.human(`${person}@example.org`, `subject-${person}`);
		if (!member) throw Error("missing fixture member");
		return member;
	};
	async function apply(action: Action) {
		const s = await login("sam");
		return dir.apply("sam", (await dir.plan(s, action, s.version)).id);
	}
	const address = "family@household.test";
	await apply({
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	await apply({ op: "account", id: "family", address });
	await apply({ op: "share", member: "sam", account: "family", role: "send" });
	await apply({ op: "share", member: "lee", account: "family", role: "read" });
	const scope = await mailbox(env, "family");
	async function deliver(which: string, parent?: string) {
		const raw = new TextEncoder().encode(
			[
				"From: Taylor <t@example.test>",
				`To: ${address}`,
				"Subject: Practice",
				`Message-ID: <${which}@example.test>`,
				...(parent
					? [`References: <${parent}@example.test>`, `In-Reply-To: <${parent}@example.test>`]
					: []),
				"",
				"Can you come?",
				"",
			].join("\r\n"),
		);
		const receipt = await acceptMessage(scope, raw, {
			mailFrom: "t@example.test",
			rcptTo: address,
			source: "test",
			authResults: null,
			forwardTo: null,
		});
		return (await accountStub(scope).ingest(receipt.receiptId, parseEmail(raw))).emailId;
	}
	const id = await deliver("school");
	if (!id) throw Error("Failed to deliver school fixture");
	const client =
		(person: string) =>
		async (method: string, args: Args = {}, collab = true) => {
			const e = await mailbox(env, person, await login(person));
			e.BASE_ENV = env;
			const using = [CAP_CORE, CAP_MAIL, ACTIVITY, ...(collab ? [CAP_COLLABORATION] : [])];
			const result = await multiRequest(
				e,
				{ using, methodCalls: [[method, { accountId: "family", ...args }, "c"]] },
				{ kind: "owner" },
			);
			expect(result.status).toBe(200);
			const [response] = (JSON.parse(result.body) as { methodResponses: Invocation[] })
				.methodResponses;
			if (!response) throw Error("missing response");
			return response[1];
		};
	const sam = client("sam"),
		lee = client("lee");
	const boxes = (await lee("Mailbox/get")).list as { role: string; id: string }[];
	const folder = (role: string) => required(boxes.find((x) => x.role === role)).id;
	const inbox = folder("inbox"),
		archive = folder("archive");
	const email = async (user: typeof lee) =>
		required(((await user("Email/get", { ids: [id] })).list as Args[])[0]);
	const threadId = (await email(lee)).threadId as string;
	const read = (user: typeof lee, seen = true) =>
		user("Email/set", { update: { [id]: { "keywords/$seen": seen || null } } });
	const dismiss = (user: typeof lee, ifInState?: unknown) =>
		user("Email/set", {
			ifInState,
			update: { [id]: { [`mailboxIds/${inbox}`]: null, [`mailboxIds/${archive}`]: true } },
		});
	const get = (user: typeof lee) => user("Collaboration/get", { ids: [threadId] });
	const thread = async (user: typeof lee) => required(((await get(user)).list as Args[])[0]);
	const note = {
		threadId,
		clientId: crypto.randomUUID(),
		body: "@lee Can you pick up?",
		mentions: ["lee"],
	};
	const post = (changes: Args = {}) =>
		sam("Collaboration/set", { create: { n: { ...note, ...changes } } });
	return {
		sam,
		lee,
		read,
		email,
		dismiss,
		thread,
		threadId,
		id,
		inbox,
		archive,
		note,
		get,
		post,
		apply,
		deliver,
	};
}

describe("shared Family inbox", () => {
	beforeEach(async () => {
		await reset();
	});
	it("separates first human attention, personal unread and explicit mentions", async () => {
		const {
			sam,
			lee,
			read,
			email,
			dismiss,
			thread,
			id,
			inbox,
			archive,
			note,
			get,
			post,
			deliver,
			threadId,
		} = await setup();
		expect(await thread(lee)).toMatchObject({ unseenByAnyone: true, needsYou: false });
		expect(await read(sam)).toMatchObject({ updated: { [id]: null } });
		expect((await email(lee)).keywords).not.toHaveProperty("$seen");
		await read(sam, false);
		expect((await thread(lee)).unseenByAnyone).toBe(false);
		await dismiss(lee);
		await dismiss(sam);
		const stale = (await get(lee)).state;
		const posted = await post();
		expect(posted.created).toMatchObject({ n: { id: expect.any(String) } });
		expect(await dismiss(lee, stale)).toMatchObject({ type: "stateMismatch" });
		expect((await email(lee)).mailboxIds).toEqual({ [inbox]: true });
		expect((await email(sam)).mailboxIds).toEqual({ [archive]: true });
		expect(await get(lee)).toMatchObject({
			memberId: "lee",
			canPost: false,
			members: expect.arrayContaining(["sam", "lee"]),
		});
		await read(lee);
		expect(await thread(lee)).toMatchObject({
			needsYou: true,
			latestMentionId: expect.any(String),
			notes: [{ body: note.body, author: "member:sam", mentions: ["lee"] }],
		});
		expect((await thread(sam)).needsYou).toBe(false);
		await dismiss(lee);
		expect((await post()).created).toEqual(posted.created);
		expect((await thread(lee)).needsYou).toBe(false);
		expect((await email(lee)).mailboxIds).toEqual({ [archive]: true });
		expect(JSON.stringify(await email(lee))).not.toContain(note.body);
		expect(JSON.stringify(await lee("Activity/query"))).not.toContain(note.body);
		const reply = await deliver("tomorrow", "school");
		expect((await lee("Email/get", { ids: [reply] })).list).toMatchObject([
			{ threadId, mailboxIds: { [inbox]: true } },
		]);
		expect((await thread(sam)).unseenByAnyone).toBe(true);
	});
	it("validates authors and active members, rejects stale grants and leaves notes internal", async () => {
		const { sam, lee, threadId, post, note, apply } = await setup();
		expect(await lee("Collaboration/set", { create: { n: note } })).toMatchObject({
			type: "forbidden",
		});
		expect(await sam("Collaboration/get", { ids: [threadId] }, false)).toMatchObject({
			type: "unknownMethod",
		});
		expect(await sam("Collaboration/get", { accountId: "sam", ids: [threadId] })).toMatchObject({
			type: "forbidden",
		});
		for (const bad of [
			{ author: "member:lee" },
			{ mentions: ["absent"] },
			{ mentions: ["lee", "lee"] },
			{ body: "  " },
			{ body: "é".repeat(2049) },
		]) {
			expect((await post(bad)).notCreated).toMatchObject({ n: { type: "invalidProperties" } });
		}
		await post();
		expect((await post({ body: "changed" })).notCreated).toMatchObject({
			n: { type: "invalidProperties" },
		});
		await apply({ op: "share", member: "lee", account: "family", role: "remove" });
		expect(await lee("Collaboration/get", { ids: [threadId] })).toMatchObject({
			type: "accountNotFound",
		});
		expect((await post({ clientId: crypto.randomUUID() })).notCreated).toMatchObject({
			n: { type: "invalidProperties" },
		});
	});
	it("paginates notes in creation order, including multiple writes in a transaction", async () => {
		const { sam, threadId, post } = await setup();
		await post({ body: "first", mentions: [] });
		const create = Object.fromEntries(
			Array.from({ length: 20 }, (_, i) => [
				`n${i}`,
				{ threadId, clientId: crypto.randomUUID(), body: String(i) },
			]),
		);
		await sam("Collaboration/set", { create });
		const { list } = await sam("Collaboration/get", { ids: [threadId] });
		const page = required(
			(list as { notes: { id: string; body: string }[]; hasOlderNotes: boolean }[])[0],
		);
		expect(page.hasOlderNotes).toBe(true);
		expect(page.notes.map((n) => n.body)).toEqual(Object.values(create).map((n) => n.body));
		const previous = await sam("Collaboration/get", {
			ids: [threadId],
			before: required(page.notes[0]).id,
		});
		expect(previous.list).toMatchObject([{ hasOlderNotes: false, notes: [{ body: "first" }] }]);
	});
});

// SPDX-License-Identifier: AGPL-3.0-only
// All recipients are synthetic. The household test profile uses Miniflare's
// local Email binding with remote bindings disabled and no SMTP routes.
import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { activityRoutes } from "../src/household/activity";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { ACTIVITY, householdSession, multiRequest } from "../src/household/shared";
import { acceptMessage } from "../src/ingest/accept";
import { CAP_CORE, CAP_MAIL, CAP_OUTBOUND, CAP_SUBMISSION } from "../src/jmap/protocol";
import { session } from "../src/jmap/routes";
import { parseEmail } from "../src/mailcore";

type Args = Record<string, unknown>;
type Call = [string, Args, string];
const accountId = "family",
	address = "family@household.test",
	to = "taylor@example.test";
const call = (method: string, args: Args = {}, tag = method): Call => [
	method,
	{ accountId, ...args },
	tag,
];
function created(results: Call[], method: string, key: string) {
	const data = results.find((r) => r[0] === method)?.[1].created as
		| Record<string, { id: string; threadId: string; undoStatus?: string }>
		| undefined;
	const row = data?.[key];
	if (!row) throw new Error(`Missing ${method} result ${JSON.stringify(results)}`);
	return row;
}
async function setup() {
	const dir = directory(env);
	async function apply(action: Action, person = "sam") {
		const session = await dir.human(`${person}@example.org`, `subject-${person}`);
		if (!session) throw Error("Missing member");
		const plan = await dir.plan(session, action, session.version);
		return dir.apply(person, plan.id);
	}
	await apply({
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	await apply({ op: "account", id: accountId, address });
	const role = (member: string, role: "read" | "organize" | "send" | "remove") =>
		apply({ op: "share", member, account: accountId, role });
	await role("lee", "send");
	await role("sam", "organize");
	await apply({ op: "clients", protocols: ["jmap"] });
	async function client(person: string) {
		const { password } = await apply(
			{ op: "password", name: "Fixture", protocols: ["jmap"] },
			person,
		);
		if (!password) throw Error("Missing test app password");
		return async (...methodCalls: Call[]) => {
			const member = await dir.authenticate(password, true);
			if (!member) throw Error("Missing current member");
			const scoped = await mailbox(env, person, member);
			scoped.BASE_ENV = env;
			const r = await multiRequest(
				scoped,
				{ using: [CAP_CORE, CAP_MAIL, CAP_SUBMISSION, CAP_OUTBOUND, ACTIVITY], methodCalls },
				{ kind: "owner" },
			);
			expect(r.status).toBe(200);
			return (JSON.parse(r.body) as { methodResponses: Call[] }).methodResponses;
		};
	}
	const lee = await client("lee"),
		sam = await client("sam");
	const scope = await mailbox(env, accountId);
	const target = accountStub(scope);
	const raw = new TextEncoder().encode(
		[
			`From: Taylor <${to}>`,
			`To: ${address}`,
			"Subject: Picnic",
			"Message-ID: <picnic@example.test>",
			"Date: Wed, 02 Dec 2026 12:00:00 +0000",
			"",
			"Can you come?",
			"",
		].join("\r\n"),
	);
	const receipt = await acceptMessage(scope, raw, {
		mailFrom: to,
		rcptTo: address,
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const original = (await target.ingest(receipt.receiptId, parseEmail(raw))).emailId;
	for (const user of [lee, sam]) {
		const [senders] = await user(call("Sender/get"));
		expect(senders?.[1]).toMatchObject({
			accountId,
			primary: address,
			addresses: [address],
			granted: [address],
			list: [expect.objectContaining({ email: address })],
		});
	}
	const [identities, folders, received] = await lee(
		call("Identity/get"),
		call("Mailbox/get"),
		call("Email/get", { ids: [original], properties: ["id", "threadId"] }),
	);
	if (!identities || !folders || !received) throw Error("Missing shared setup responses");
	const identity = (identities[1].list as { email: string; id: string }[]).find(
		(i) => i.email === address,
	);
	const boxes = folders[1].list as { id: string; role: string }[];
	const drafts = boxes.find((m) => m.role === "drafts")?.id;
	const sent = boxes.find((m) => m.role === "sent")?.id;
	const threadId = (received[1].list as { threadId: string }[])[0]?.threadId;
	if (!identity || !drafts || !sent || !threadId)
		throw new Error("Missing shared mailbox defaults");
	const draft = call("Email/set", {
		create: {
			draft: {
				mailboxIds: { [drafts]: true },
				keywords: { $draft: true, $seen: true },
				from: [{ email: address }],
				to: [{ email: to }],
				subject: "Re: Picnic",
				inReplyTo: ["picnic@example.test"],
				references: ["picnic@example.test"],
				bodyValues: { t: { value: "Yes, thanks." } },
				textBody: [{ partId: "t", type: "text/plain" }],
			},
		},
	});
	const edit = (draftReplaces: string) => {
		const { draft: previous } = draft[1].create as { draft: Args };
		return call("Email/set", {
			create: { draft: { ...previous, subject: "New plans", draftReplaces } },
		});
	};
	const submit = (emailId: string, destroy = false, extra: Args = {}) =>
		call("EmailSubmission/set", {
			create: {
				reply: {
					identityId: identity.id,
					...extra,
					emailId,
					envelope: {
						mailFrom: { email: address, parameters: { HOLDFOR: "300" } },
						rcptTo: [{ email: to, parameters: null }],
					},
				},
			},
			...(destroy ? { onSuccessDestroyEmail: ["#reply"] } : {}),
		});
	const sending = (enabled: boolean) => apply({ op: "sending", enabled });
	const submission = async (id: string) => {
		const [get] = await sam(call("EmailSubmission/get", { ids: [id] }));
		if (!get) throw Error("No submission response");
		return (get[1].list as Args[])[0];
	};
	const sentMessages = async () =>
		(await sam(call("Email/query", { filter: { inMailbox: sent } })))[0]?.[1].ids as string[];
	// Move only the designated future job to the present, then exercise the real
	// AccountDO alarm and Miniflare transport as in the single-account suite.
	const stub = env.ACCOUNT.get(target.id);
	async function release(id: string) {
		await runInDurableObject(stub, async (_, state) => {
			state.storage.sql.exec(
				"UPDATE job SET due_at=0 WHERE kind='send' AND json_extract(payload,'$.submissionId')=?",
				id,
			);
			state.storage.sql.exec("UPDATE outbox SET send_at=0 WHERE id=?", id);
		});
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);
	}
	const attempts = (id: string) =>
		runInDurableObject(
			stub,
			async (_, state) =>
				state.storage.sql.exec("SELECT id FROM send_attempt WHERE submission_id=?", id).toArray()
					.length,
		);
	return {
		lee,
		sam,
		role,
		suspend: () => apply({ op: "suspend", account: "lee", suspended: true }),
		sending,
		draft,
		edit,
		submit,
		threadId,
		submission,
		release,
		sentMessages,
		attempts,
		target,
	};
}
beforeEach(async () => {
	await reset();
});
describe("Shared draft activity", () => {
	it("shows one edit immediately and keeps both JMAP changes across cleanup and activity cursors", async () => {
		const s = await setup();
		const sam = await directory(env).human("sam@example.org", "subject-sam");
		if (!sam) throw Error("Missing member");
		const viewer = await mailbox(env, "sam", sam);
		viewer.BASE_ENV = env;
		const { accounts } = householdSession(session(viewer, viewer.PUBLIC_ORIGIN), viewer);
		expect(accounts).toMatchObject({
			family: { accountCapabilities: { [ACTIVITY]: { draftEdits: true } } },
		});
		const first = await s.sam(s.draft);
		const original = created(first, "Email/set", "draft").id;
		const edited = await s.lee(s.edit(original));
		const next = created(edited, "Email/set", "draft").id;
		const emails = async (after = 0) =>
			(await s.target.sharedActivity(after)).filter((r) => r.kind === "Email");
		const rows = await emails();
		expect(rows.slice(-2)).toMatchObject([
			{ item: original, op: "c", actor: "member:sam" },
			{ item: next, op: "c", actor: "member:lee", detail: { draftReplaces: original } },
		]);
		const cleanup = call("Email/set", {
			ifInState: edited[0]?.[1].newState,
			destroy: [original],
			draftReplacedBy: { [original]: next },
		});
		expect((await s.lee(cleanup))[0]?.[1].destroyed).toEqual([original]);
		expect(await emails(rows.at(-1)?.seq)).toEqual([]);
		expect(await emails()).toEqual(rows);
		const [changes] = await s.sam(call("Email/changes", { sinceState: first[0]?.[1].newState }));
		expect(changes?.[1]).toMatchObject({ created: [next], destroyed: [original] });
		const page = await activityRoutes.request("/admin/activity/box/family", {}, viewer);
		const body = await page.text();
		expect(body.match(/Edited a draft/g)).toHaveLength(1);
		expect(body.match(/Created a draft/g)).toHaveLength(1);
		expect(body).not.toContain("Removed a draft");
		expect(body).toContain("New plans");
	});
	it("recognizes retried cleanup after a later revision has replaced the intermediate copy", async () => {
		const s = await setup();
		const first = created(await s.sam(s.draft), "Email/set", "draft").id;
		const second = created(await s.lee(s.edit(first)), "Email/set", "draft").id;
		const third = created(await s.sam(s.edit(second)), "Email/set", "draft").id;
		const remove = async (user: typeof s.sam, id: string, next: string) => {
			const [snapshot] = await user(call("Email/get", { ids: [id], properties: ["id"] }));
			const [cleanup] = await user(
				call("Email/set", {
					ifInState: snapshot?.[1].state,
					destroy: [id],
					draftReplacedBy: { [id]: next },
				}),
			);
			expect(cleanup?.[1].destroyed).toEqual([id]);
		};
		await remove(s.sam, second, third);
		await remove(s.lee, first, second);
		const [feed] = await s.lee(call("Activity/query"));
		if (!feed) throw Error("No activity");
		const changes = (feed[1].list as { kind: string }[]).filter((r) => r.kind === "Email");
		expect(changes.slice(1)).toMatchObject([
			{ op: "c", item: first },
			{ op: "c", item: second, detail: { draftReplaces: first } },
			{ op: "c", item: third, detail: { draftReplaces: second } },
		]);
	});
	it("keeps independent removals even with the same subject, a wrong member, or a stale link", async () => {
		const s = await setup();
		const create = async () => created(await s.sam(s.draft), "Email/set", "draft").id;
		const edit = async (id: string) => created(await s.lee(s.edit(id)), "Email/set", "draft").id;
		const first = await create(),
			other = await create(),
			changed = await create(),
			dropped = await create();
		const replacement = await edit(first),
			newer = await edit(changed);
		await edit(dropped);
		await s.sam(
			call("Email/set", {
				destroy: [first],
				draftReplacedBy: { [first]: replacement },
			}),
		);
		await s.sam(call("Email/set", { update: { [changed]: { "keywords/$important": true } } }));
		await s.lee(
			call("Email/set", {
				destroy: [other, changed, dropped],
				draftReplacedBy: { [other]: replacement, [changed]: newer },
			}),
		);
		const removed = (await s.target.sharedActivity(0))
			.filter((r) => r.kind === "Email" && r.op === "d")
			.map((r) => r.item);
		expect(removed).toEqual([first, other, changed, dropped]);
	});
});

describe("Shared JMAP replies", () => {
	it("sends a threaded reply once and distinguishes requesting member from background transport", async () => {
		const s = await setup();
		await s.sending(true);
		const result = await s.lee(s.draft, s.submit("#draft", true));
		const draft = created(result, "Email/set", "draft"),
			reply = created(result, "EmailSubmission/set", "reply");
		expect(draft.threadId).toBe(s.threadId);
		expect(reply).toMatchObject({ threadId: s.threadId, undoStatus: "pending" });
		expect(
			result.find((r) => r[0] === "Email/set" && r[2] === "EmailSubmission/set")?.[1].destroyed,
		).toEqual([draft.id]);
		expect(await s.sentMessages()).toEqual([]);
		await s.release(reply.id);
		expect(await s.submission(reply.id)).toMatchObject({
			sendState: "accepted",
			undoStatus: "final",
		});
		expect(await s.attempts(reply.id)).toBe(1);
		const sent = await s.sentMessages();
		expect(sent).toHaveLength(1);
		const [get, activity] = await s.lee(
			call("Email/get", { ids: sent, properties: ["threadId", "from", "subject", "keywords"] }),
			call("Activity/query"),
		);
		expect(get?.[1].list).toMatchObject([
			{
				threadId: s.threadId,
				subject: "Re: Picnic",
				from: [{ email: address }],
				keywords: { $seen: true },
			},
		]);
		const log = activity?.[1].list as Args[];
		expect(log).toContainEqual(
			expect.objectContaining({ actor: "member:lee", kind: "Email", item: draft.id, op: "c" }),
		);
		expect(log).toContainEqual(
			expect.objectContaining({
				actor: "member:lee",
				kind: "EmailSubmission",
				item: reply.id,
				op: "c",
				detail: expect.objectContaining({ state: "queued" }),
			}),
		);
		expect(log).toContainEqual(
			expect.objectContaining({
				actor: "server",
				kind: "EmailSubmission",
				item: reply.id,
				detail: expect.objectContaining({ state: "accepted" }),
			}),
		);
		const rows = await s.target.sharedActivity(0, Number.MAX_SAFE_INTEGER);
		expect(
			rows.find((r) => r.item === reply.id && r.detail?.state === "accepted")?.requestedBy,
		).toBe("member:lee");
	}, 15000);
	it("replays a lost result but refuses a competing edit with another Email ID", async () => {
		const s = await setup();
		await s.sending(true);
		await s.role("sam", "send");
		const original = created(await s.lee(s.draft), "Email/set", "draft");
		const fork = created(await s.sam(s.draft), "Email/set", "draft");
		expect(original.id).not.toBe(fork.id);
		const sharedDraftKey = "a".repeat(32);
		const first = s.submit(original.id, false, { sharedDraftKey, idempotencyKey: "a" });
		const answer = created(await s.lee(first), "EmailSubmission/set", "reply");
		expect(created(await s.lee(first), "EmailSubmission/set", "reply").id).toBe(answer.id);
		const other = await s.sam(s.submit(fork.id, false, { sharedDraftKey, idempotencyKey: "b" }));
		expect(other[0]?.[1].notCreated).toMatchObject({ reply: { type: "invalidEmail" } });
		expect(await s.attempts(answer.id)).toBe(0);
	}, 15000);
	it("keeps disabled drafts, blocks a competing sender and holds queued work when sending switches off", async () => {
		const s = await setup();
		const draft = created(await s.lee(s.draft), "Email/set", "draft");
		expect((await s.lee(s.submit(draft.id, true)))[0]?.[1].notCreated).toMatchObject({
			reply: { type: "forbiddenToSend" },
		});
		expect((await s.sam(call("Email/get", { ids: [draft.id] })))[0]?.[1].list).toHaveLength(1);
		await s.sending(true);
		expect((await s.sam(s.submit(draft.id)))[0]?.[1].type).toBe("forbidden");
		const reply = created(await s.lee(s.submit(draft.id)), "EmailSubmission/set", "reply");
		await s.role("sam", "send");
		expect((await s.sam(s.submit(draft.id)))[0]?.[1].notCreated).toMatchObject({
			reply: { type: "invalidEmail" },
		});
		await s.sending(false);
		await s.release(reply.id);
		expect(await s.submission(reply.id)).toMatchObject({
			sendState: "held",
			undoStatus: "pending",
		});
		expect(await s.attempts(reply.id)).toBe(0);
		await s.sending(true);
		expect(await s.submission(reply.id)).toMatchObject({ sendState: "held" });
		await s.sam(
			call("EmailSubmission/set", { update: { [reply.id]: { undoStatus: "canceled" } } }),
		);
		expect(await s.submission(reply.id)).toMatchObject({ sendState: "canceled" });
		expect(await s.sentMessages()).toEqual([]);
	}, 15000);
	it.each(["read", "organize", "remove", "suspend"] as const)(
		"holds a scheduled reply after sender permission changes to %s",
		async (change) => {
			const s = await setup();
			await s.sending(true);
			// Sam wrote this draft. Lee submitted it. Only the submitting member's
			// current send rights can authorize its release.
			const draft = created(await s.sam(s.draft), "Email/set", "draft");
			const reply = created(await s.lee(s.submit(draft.id)), "EmailSubmission/set", "reply");
			await s.role("sam", "send");
			if (change === "suspend") await s.suspend();
			else {
				await s.role("lee", change);
				expect((await s.lee(s.submit(draft.id)))[0]?.[1].type).toBe(
					change === "remove" ? "accountNotFound" : "forbidden",
				);
			}
			await s.release(reply.id);
			expect(await s.submission(reply.id)).toMatchObject({ sendState: "held" });
			expect(await s.attempts(reply.id)).toBe(0);
			expect(await s.sentMessages()).toHaveLength(0);
			const history = await s.target.sharedActivity(0, Number.MAX_SAFE_INTEGER);
			expect(history.find((r) => r.item === draft.id && r.op === "c")?.actor).toBe("member:sam");
			expect(
				history.find((r) => r.item === reply.id && r.detail?.state === "held")?.requestedBy,
			).toBe("member:lee");
		},
		15000,
	);
});

// SPDX-License-Identifier: AGPL-3.0-only
// All addresses and agent keys are synthetic. Miniflare handles the local Email binding.
import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { multiRequest, sharedAgentRequest } from "../src/household/shared";
import { acceptMessage } from "../src/ingest/accept";
import {
	type Args,
	CAP_COLLABORATION,
	CAP_CORE,
	CAP_MAIL,
	CAP_SUBMISSION,
	type Invocation,
} from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";

const accountId = "family",
	address = "family@household.test",
	teacher = "teacher@example.test";
const key = "key:school";
const actor = {
	kind: "agent" as const,
	clientId: key,
	grantId: key,
	clientName: "School",
	tool: "shared_jmap",
};
const author = `agent:sam:${key}`;
const call = (name: string, args: Args = {}): Invocation => [name, { accountId, ...args }, name];
function responses(result: { status: number; body: string }) {
	expect(result.status).toBe(200);
	return (JSON.parse(result.body) as { methodResponses: Invocation[] }).methodResponses;
}
async function setup() {
	const d = directory(env);
	async function member() {
		const session = await d.human("sam@example.org", "subject-sam");
		if (!session) throw Error("Missing member");
		return session;
	}
	async function apply(action: Action) {
		const session = await member();
		const plan = await d.plan(session, action, session.version);
		return d.apply("sam", plan.id);
	}
	const share = (role: "read" | "organize" | "send") =>
		apply({ op: "share", member: "sam", account: accountId, role });
	const grant = (role: "read" | "draft" | "send" | "none", notes = false, agent = key) =>
		apply({ op: "agentShare", account: accountId, agent, role, notes });
	await apply({ op: "account", id: accountId, address });
	await share("send");
	await d.associate("school.access", "sam", key);
	await d.associate("second.access", "sam", "key:second");
	async function scope() {
		const s = await d.service("school.access", true);
		if (!s) throw Error("Missing service");
		const scoped = await mailbox(env, "sam", s);
		scoped.BASE_ENV = env;
		return scoped;
	}
	async function agent(...calls: Invocation[]) {
		return responses(await sharedAgentRequest(await scope(), actor, accountId, calls));
	}
	async function human(...methodCalls: Invocation[]) {
		const scoped = await mailbox(env, "sam", await member());
		scoped.BASE_ENV = env;
		return responses(
			await multiRequest(
				scoped,
				{ using: [CAP_CORE, CAP_MAIL, CAP_SUBMISSION, CAP_COLLABORATION], methodCalls },
				{ kind: "owner" },
			),
		);
	}
	return {
		d,
		share,
		grant,
		scope,
		agent,
		human,
		enableSending: () => apply({ op: "sending", enabled: true }),
	};
}

async function schoolThread() {
	const s = await setup();
	const scoped = await mailbox(env, accountId);
	const target = accountStub(scoped);
	const raw = new TextEncoder().encode(
		[
			`From: ${teacher}`,
			`To: ${address}`,
			"Subject: Field trip",
			"Message-ID: <trip@example.test>",
			"Date: Wed, 02 Dec 2026 12:00:00 +0000",
			"",
			"Can you volunteer?",
			"",
		].join("\r\n"),
	);
	const receipt = await acceptMessage(scoped, raw, {
		mailFrom: teacher,
		rcptTo: address,
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const id = (await target.ingest(receipt.receiptId, parseEmail(raw))).emailId;
	const read = call("Email/get", { ids: [id], properties: ["threadId", "keywords", "subject"] });
	const [original, boxes, identities] = await s.human(
		read,
		call("Mailbox/get"),
		call("Identity/get"),
	);
	if (!original || !boxes || !identities) throw Error("Missing shared mailbox responses");
	const threadId = (original[1].list as { threadId: string }[])[0]?.threadId;
	const drafts = (boxes[1].list as { role: string; id: string }[]).find(
		(b) => b.role === "drafts",
	)?.id;
	const identityId = (identities[1].list as { email: string; id: string }[]).find(
		(i) => i.email === address,
	)?.id;
	if (!id || !threadId || !drafts || !identityId) throw Error("Missing shared thread setup");
	const notes = call("Collaboration/get", { ids: [threadId] });
	const comment = call("Collaboration/set", {
		create: { note: { threadId, clientId: crypto.randomUUID(), body: "Check calendars first." } },
	});
	const draft = call("Email/set", {
		create: {
			draft: {
				mailboxIds: { [drafts]: true },
				keywords: { $draft: true, $seen: true },
				from: [{ email: address }],
				to: [{ email: teacher }],
				subject: "Re: Field trip",
				inReplyTo: ["trip@example.test"],
				references: ["trip@example.test"],
				bodyValues: { t: { value: "I can help." } },
				textBody: [{ partId: "t", type: "text/plain" }],
			},
		},
	});
	const submit = (emailId: string, extra: Args = {}) =>
		call("EmailSubmission/set", {
			create: {
				reply: {
					identityId,
					emailId,
					envelope: {
						mailFrom: { email: address, parameters: { HOLDFOR: "300" } },
						rcptTo: [{ email: teacher, parameters: null }],
					},
				},
			},
			...extra,
		});
	return { ...s, target, id, read, threadId, notes, comment, draft, submit };
}

beforeEach(async () => {
	await reset();
});

it("opts in a single key, caps grants at the member role and invalidates stale grants", async () => {
	const s = await setup();
	const list = call("Mailbox/get");
	await expect(s.agent(list)).rejects.toThrow("Shared inbox access denied");
	await expect(s.grant("read", false, "key:unknown")).rejects.toThrow(
		"Choose one of your agent keys",
	);
	await s.share("read");
	await expect(s.grant("draft")).rejects.toThrow("exceeds your mailbox permissions");
	await s.share("organize");
	await expect(s.grant("send")).rejects.toThrow("exceeds your mailbox permissions");
	await s.grant("draft");
	expect((await s.agent(list))[0]?.[0]).toBe("Mailbox/get");
	const second = await s.d.service("second.access", true);
	expect(second?.agentShares).toEqual([]);
	expect(second?.boxes.map((b) => b.id)).toEqual(["sam"]);
	const stale = await s.scope();
	await s.share("read");
	await expect(sharedAgentRequest(stale, actor, accountId, [list])).rejects.toThrow(
		"Shared inbox access changed",
	);
	await expect(s.agent(list)).rejects.toThrow("Shared inbox access denied");
	await s.grant("read");
	await s.d.forgetAgent("sam", key);
	expect(await s.d.service("school.access", true)).toBeNull();
	await s.d.associate("school.access", "sam", key);
	await expect(s.agent(list)).rejects.toThrow("Shared inbox access denied");
});

it("keeps agent reads separate and only exposes internal notes when granted", async () => {
	const s = await schoolThread();
	await s.grant("read");
	const [message, privateNotes, mark, create] = await s.agent(
		s.read,
		s.notes,
		call("Email/set", { update: { [s.id]: { "keywords/$seen": true } } }),
		["Email/set", s.draft[1], "draft"],
	);
	expect(message?.[1].list).toMatchObject([{ subject: "Field trip" }]);
	expect(privateNotes?.[1].type).toBe("unknownMethod");
	expect(mark?.[1].type).toBe("forbidden");
	expect(create?.[1].type).toBe("forbidden");
	await s.grant("read", true);
	const [notes, comment] = await s.agent(s.notes, s.comment);
	expect(notes?.[1]).toMatchObject({ canPost: false, list: [{ notes: [] }] });
	expect(comment?.[1].type).toBe("forbidden");
	const [inbox, status] = await s.human(s.read, s.notes);
	if (!inbox) throw Error("Missing human inbox");
	expect((inbox[1].list as Args[])[0]?.keywords).not.toHaveProperty("$seen");
	expect(status?.[1].list).toMatchObject([{ unseenByAnyone: true, notes: [] }]);
});

it("credits the personal agent for drafts and comments while forbidding unrelated changes", async () => {
	const s = await schoolThread();
	await s.grant("draft");
	expect((await s.agent(s.comment))[0]?.[1].type).toBe("unknownMethod");
	await s.grant("draft", true);
	const [draft, note, submission, folder, destroy] = await s.agent(
		s.draft,
		s.comment,
		s.submit("#draft"),
		call("Mailbox/set", { create: { folder: { name: "Archive copy" } } }),
		["Email/set", { accountId, destroy: [s.id] }, "destroy"],
	);
	expect(draft?.[1].created).toMatchObject({ draft: { threadId: s.threadId } });
	expect(note?.[1].created).toHaveProperty("note.id");
	for (const result of [submission, folder, destroy]) expect(result?.[1].type).toBe("forbidden");
	const [status] = await s.human(s.notes);
	expect(status?.[1].list).toMatchObject([
		{ draftBy: author, unseenByAnyone: true, notes: [{ author, body: "Check calendars first." }] },
	]);
});

it.each([
	{ revoke: true, state: "held", attempts: 0 },
	{ revoke: false, state: "accepted", attempts: 1 },
])(
	"allows only draft submission and checks delegation at delivery ($state)",
	async ({ revoke, state: sendState, attempts: expectedAttempts }) => {
		const s = await schoolThread();
		await s.enableSending();
		await s.grant("send");
		expect(await s.d.authorizedSender(accountId, author)).toBe(true);
		expect((await s.agent(s.submit(s.id)))[0]?.[1].type).toBe("forbidden");
		const [draft, blocked] = await s.agent(
			s.draft,
			s.submit("#draft", { onSuccessDestroyEmail: ["#reply"] }),
		);
		expect(blocked?.[1].type).toBe("forbidden");
		if (!draft) throw Error("Missing agent draft");
		const emailId = (draft[1].created as { draft: { id: string } }).draft.id;
		expect(
			(
				await s.agent(
					s.submit(emailId, { onSuccessUpdateEmail: { "#reply": { "keywords/$seen": true } } }),
				)
			)[0]?.[1].type,
		).toBe("forbidden");
		const [submission] = await s.agent(s.submit(emailId));
		if (!submission) throw Error("Missing agent submission");
		expect(submission[1].created).toMatchObject({
			reply: { threadId: s.threadId, undoStatus: "pending" },
		});
		const id = (submission[1].created as { reply: { id: string } }).reply.id;
		expect(await s.target.sharedActivity(0)).toContainEqual(
			expect.objectContaining({ kind: "EmailSubmission", op: "c", item: id, actor: author }),
		);
		if (revoke) {
			await s.grant("none");
			expect(await s.d.authorizedSender(accountId, author)).toBe(false);
			await expect(s.agent(s.read)).rejects.toThrow("Shared inbox access denied");
		}
		const stub = env.ACCOUNT.get(s.target.id);
		await runInDurableObject(stub, async (_, state) => {
			state.storage.sql.exec(
				"UPDATE job SET due_at=0 WHERE kind='send' AND json_extract(payload,'$.submissionId')=?",
				id,
			);
			state.storage.sql.exec("UPDATE outbox SET send_at=0 WHERE id=?", id);
		});
		await runDurableObjectAlarm(stub);
		const [get, status] = await s.human(call("EmailSubmission/get", { ids: [id] }), s.notes);
		expect(get?.[1].list).toMatchObject([{ sendState }]);
		expect(status?.[1].list).toMatchObject([
			{ replyBy: revoke ? null : author, unseenByAnyone: true },
		]);
		const attempts = await runInDurableObject(
			stub,
			async (_, state) =>
				state.storage.sql.exec("SELECT id FROM send_attempt WHERE submission_id=?", id).toArray()
					.length,
		);
		expect(attempts).toBe(expectedAttempts);
	},
);

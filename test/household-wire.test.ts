// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset } from "cloudflare:test";
import { expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { householdSession, multiRequest } from "../src/household/shared";
import { acceptMessage } from "../src/ingest/accept";
import {
	type Args,
	CAP_COLLABORATION,
	CAP_CORE,
	CAP_MAIL,
	CAP_OUTBOUND,
	type Invocation,
} from "../src/jmap/protocol";
import { session } from "../src/jmap/routes";
import { parseEmail } from "../src/mailcore";
import { listen } from "./household-socket";

it("presents one Family thread to Courier with separate attention for both members", async ({
	task,
}) => {
	await reset();
	const dir = directory(env);
	const accountId = "family",
		address = "family@household.test";
	async function login(person: string) {
		const member = await dir.human(`${person}@example.org`, `subject-${person}`);
		if (!member) throw Error("Missing fixture login");
		return member;
	}
	async function apply(action: Action) {
		const owner = await login("sam");
		await dir.apply("sam", (await dir.plan(owner, action, owner.version)).id);
	}
	await apply({
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	await apply({ op: "account", id: accountId, address });
	await apply({ op: "share", member: "sam", account: accountId, role: "send" });
	await apply({ op: "share", member: "lee", account: accountId, role: "read" });

	const family = await mailbox(env, accountId);
	const raw = new TextEncoder().encode(
		"From: coach@example.test\r\nTo: family@household.test\r\nSubject: Practice\r\n\r\nPickup at four.\r\n",
	);
	const receipt = await acceptMessage(family, raw, {
		mailFrom: "coach@example.test",
		rcptTo: address,
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const { emailId } = await accountStub(family).ingest(receipt.receiptId, parseEmail(raw));
	if (!emailId) throw Error("Missing delivery");

	async function client(person: string) {
		const e = await mailbox(env, person, await login(person));
		e.BASE_ENV = env;
		async function call(name: string, args: Args = {}) {
			const result = await multiRequest(
				e,
				{
					using: [CAP_CORE, CAP_MAIL, CAP_COLLABORATION, CAP_OUTBOUND],
					methodCalls: [[name, { accountId, ...args }, "c"]],
				},
				{ kind: "owner" },
			);
			expect(result.status).toBe(200);
			const [method, value] = JSON.parse(result.body).methodResponses[0] as Invocation;
			expect(method).toBe(name);
			return value;
		}
		const boxes = await call("Mailbox/get");
		const mail = () => call("Email/get", { ids: [emailId] });
		const capture = async (threadId: string) => ({
			session: householdSession(session(e, e.PUBLIC_ORIGIN), e),
			boxes: await call("Mailbox/get"),
			senders: person === "sam" ? await call("Sender/get") : null,
			mail: await mail(),
			notes: await call("Collaboration/get", { ids: [threadId] }),
		});
		return { call, boxes, mail, capture };
	}
	// Bind the new login before reading either member’s directory version.
	const lee = await client("lee"),
		sam = await client("sam");
	const folder = (role: string) => {
		const id = (sam.boxes.list as { id: string; role: string }[]).find((b) => b.role === role)?.id;
		if (!id) throw Error(`No ${role}`);
		return id;
	};
	const threadId = ((await sam.mail()).list as { threadId: string }[])[0]?.threadId;
	if (!threadId) throw Error("No shared thread");
	const move = {
		[`mailboxIds/${folder("inbox")}`]: null,
		[`mailboxIds/${folder("archive")}`]: true,
	};
	await sam.call("Email/set", { update: { [emailId]: { ...move, "keywords/$seen": true } } });
	await lee.call("Email/set", { update: { [emailId]: move } });
	const reader = await listen("lee", ["Email"]);
	try {
		const posted = await sam.call("Collaboration/set", {
			create: {
				note: { threadId, clientId: crypto.randomUUID(), body: "Pickup?", mentions: ["lee"] },
			},
		});
		expect(posted.created).toHaveProperty("note.id");
		const matching = () => reader.frames.find((f) => f.changed?.family?.Email === posted.newState);
		await expect.poll(matching).toBeDefined();
		const captured = {
			sam: await sam.capture(threadId),
			lee: { ...(await lee.capture(threadId)), change: matching() },
		};
		expect(captured.sam.notes.list).toMatchObject([{ needsYou: false }]);
		expect(captured.lee.notes.list).toMatchObject([{ needsYou: true }]);

		// The Swift check reads this from Vitest’s JSON reporter. Never capture the environment.
		Object.assign(task.meta, { courier: captured });
	} finally {
		reader.ws.close();
	}
});

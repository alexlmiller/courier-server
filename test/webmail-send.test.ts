// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { mailboxes, message } from "../webmail/src/mail.js";
import {
	addresses,
	cancelSend,
	type Draft,
	discard,
	prepare,
	recipients,
	saveDraft,
	submit,
	UnknownSend,
} from "../webmail/src/send.js";
import { identities } from "../webmail/src/transport.js";
import type { Email, Identity } from "../webmail/src/types.js";
import { testClient } from "./webmail-client";

const me: Identity = { id: "primary", name: "Chris", email: "chris@example.test" };
const alias: Identity = { id: "alias", name: "Chris", email: "other@example.test" };
const source: Email = {
	id: "m1",
	threadId: "t",
	mailboxIds: { inbox: true },
	keywords: {},
	subject: "Re: Saturday",
	preview: "",
	receivedAt: "2026-12-12T08:00:00Z",
	hasAttachment: true,
	from: [{ email: "hannah@example.test" }],
	to: [{ email: "OTHER@example.test" }, { email: "lee@example.test" }],
	replyTo: [{ email: "reply@example.test" }],
	cc: [
		me,
		{ email: "Lee@example.test" },
		{ email: "reply@example.test" },
		{ email: "jane@example.test" },
	],
	bcc: [{ email: "private@example.test" }],
	messageId: ["one@example.test"],
	references: ["original@example.test"],
	attachments: [{ blobId: "B01", type: "application/pdf", name: "file.pdf", size: 100 }],
};

function content(identity: Identity): Draft {
	return {
		identity,
		to: recipients("Hannah <hannah@example.test>"),
		cc: recipients("lee@example.test"),
		bcc: recipients("private@example.test"),
		subject: "Saturday",
		text: "How about lunch?",
		inReplyTo: [],
		references: [],
		attachments: [],
	};
}

describe("webmail compose", () => {
	it("uses the addressed identity and Reply-To, excludes aliases, duplicates and blind copies", () => {
		const reply = prepare("all", [me, alias], "sent", source, "Earlier\nmessage");
		expect(reply.identity).toBe(alias);
		expect(reply.subject).toBe("Re: Saturday");
		expect(addresses(reply.to)).toBe("reply@example.test");
		expect(addresses(reply.cc)).toBe("lee@example.test, jane@example.test");
		expect(reply.bcc).toEqual([]);
		expect(reply.attachments).toEqual([]);
		expect(reply.inReplyTo).toEqual(source.messageId);
		expect(reply.references).toEqual(["original@example.test", "one@example.test"]);
		expect(reply.quote).toContain("> Earlier\n> message");
	});
	it("answers sent mail to the original recipients and forwards attachments without private headers", () => {
		const original = { ...source, mailboxIds: { sent: true } as const, from: [alias] };
		const followup = prepare("reply", [me, alias], "sent", original);
		expect(addresses(followup.to)).toBe("lee@example.test");
		expect(followup.identity).toBe(alias);
		const forward = prepare("forward", [me, alias], "sent", original, "Original text");
		expect(forward.text).toContain("Original text");
		expect(forward.text).not.toContain("private@example.test");
		expect(forward.attachments).toEqual(source.attachments);
		expect(forward.inReplyTo).toEqual([]);
		expect(forward.to).toEqual([]);
		expect(prepare("draft", [me], "sent", original).identity).toBeUndefined();
	});
	it("never expands an untrusted display name or malformed address into additional recipients", () => {
		expect(addresses([{ email: "a@example.test", name: "A, b@example.test" }])).toBe(
			"a@example.test",
		);
		expect(() => addresses([{ email: "a@example.test,b@example.test" }])).toThrow();
		expect(() => recipients("a@example.test b@example.test")).toThrow();
		expect(recipients("Hannah <hannah@example.test>;lee@example.test")).toHaveLength(2);
	});
	it("saves attachment revisions, submits once, and cancels the scheduled send back to Drafts", async () => {
		const client = await testClient();
		const boxes = await mailboxes(client);
		const drafts = boxes.find((m) => m.role === "drafts")?.id ?? "";
		const sent = boxes.find((m) => m.role === "sent")?.id ?? "";
		const [identity] = await identities(client);
		if (!identity) throw new Error("Missing test identity");
		const uploaded = await client.upload(new File(["Hello"], "file.txt", { type: "text/plain" }));
		const draft = content(identity);
		draft.attachments = [{ ...uploaded, name: "file.txt" }];
		const first = await saveDraft(client, drafts, draft);
		draft.attachments = first.files;
		draft.text = "How about dinner?";
		const second = await saveDraft(client, drafts, draft, first.id);
		expect(second.files[0]?.blobId).not.toBe(first.files[0]?.blobId);
		const loaded = await message(client, second.id);
		expect(loaded.attachments?.[0]).toMatchObject({ name: "file.txt", size: 5 });
		expect(loaded.bcc?.[0]?.email).toBe("private@example.test");
		expect(loaded.keywords.$draft).toBe(true);
		expect(Object.values(loaded.bodyValues ?? {})[0]?.value).toContain("dinner");
		await expect(discard(client, first.id, drafts)).rejects.toThrow(/moved/);

		const later = new Date(Date.now() + 3_600_000).toISOString();
		const submission = await submit(client, second.id, drafts, sent, draft, later);
		expect(submission.undoStatus).toBe("pending");
		expect((await message(client, second.id)).mailboxIds).toEqual({ [sent]: true });
		const state = await client.call<{ list: unknown[] }>("EmailSubmission/get", {
			ids: [submission.id],
		});
		expect(state.list[0]).toMatchObject({
			sendState: "queued",
			idempotencyKey: expect.any(String),
			envelope: {
				mailFrom: { email: identity.email, parameters: { HOLDUNTIL: later } },
				rcptTo: [
					{ email: "hannah@example.test" },
					{ email: "lee@example.test" },
					{ email: "private@example.test" },
				],
			},
		});
		await expect(submit(client, second.id, drafts, sent, draft)).rejects.toThrow(/moved/);
		await cancelSend(client, submission.id, drafts);
		const back = await message(client, second.id);
		expect(back.keywords.$draft).toBe(true);
		expect(back.mailboxIds).toEqual({ [drafts]: true });
		await discard(client, second.id, drafts);
	});
	it("adopts a replacement before cleanup and rechecks both writes on mailbox changes", async () => {
		const client = await testClient();
		const drafts = (await mailboxes(client)).find((m) => m.role === "drafts")?.id ?? "";
		const draft = content(me);
		const first = await saveDraft(client, drafts, draft);
		const call = client.call.bind(client);
		let creates = 0,
			destroys = 0,
			checks = 0,
			adopted = "";
		client.call = async <T>(name: string, args: Record<string, unknown> = {}) => {
			if (name === "EmailSubmission/query") checks++;
			if (name === "Email/set") {
				if (args.destroy) expect(adopted).toBeTruthy();
				if ((args.destroy ? destroys++ : creates++) === 0)
					throw Object.assign(new Error("Mail changed"), { type: "stateMismatch" });
			}
			return call<T>(name, args);
		};
		const next = await saveDraft(client, drafts, draft, first.id, (result) => {
			adopted = result.id;
		});
		expect(adopted).toBe(next.id);
		expect({ creates, destroys, checks }).toEqual({ creates: 2, destroys: 2, checks: 3 });
		await expect(discard(client, first.id, drafts)).rejects.toThrow(/moved/);
		await discard(client, next.id, drafts);
	});
	it("keeps the new id and refreshed attachment references if cleanup has an unknown outcome", async () => {
		const client = await testClient();
		const drafts = (await mailboxes(client)).find((m) => m.role === "drafts")?.id ?? "";
		const draft = content(me);
		const upload = await client.upload(new File(["Saved"], "saved.txt", { type: "text/plain" }));
		draft.attachments = [{ ...upload, name: "saved.txt" }];
		const first = await saveDraft(client, drafts, draft);
		draft.attachments = first.files;
		const call = client.call.bind(client);
		let removals = 0,
			latest = "";
		client.call = async <T>(name: string, args: Record<string, unknown> = {}) => {
			if (name === "Email/set" && args.destroy) {
				removals++;
				throw new Error("timeout");
			}
			return call<T>(name, args);
		};
		await expect(
			saveDraft(client, drafts, draft, first.id, (result) => {
				latest = result.id;
				draft.attachments = result.files;
			}),
		).rejects.toThrow(/timeout/);
		expect(removals).toBe(1);
		expect(latest).toBeTruthy();
		expect(latest).not.toBe(first.id);
		expect(draft.attachments[0]?.blobId).not.toBe(first.files[0]?.blobId);
		client.call = call;
		await discard(client, first.id, drafts);
		const next = await saveDraft(client, drafts, draft, latest);
		expect((await message(client, next.id)).attachments?.[0]?.name).toBe("saved.txt");
	});
	it("keeps the previous draft when a replacement is refused", async () => {
		const client = await testClient();
		const drafts = (await mailboxes(client)).find((m) => m.role === "drafts")?.id ?? "";
		const draft = content(me);
		const first = await saveDraft(client, drafts, draft);
		draft.attachments = [{ name: "gone", blobId: "missing", size: 1, type: "text/plain" }];
		await expect(saveDraft(client, drafts, draft, first.id)).rejects.toThrow();
		expect((await message(client, first.id)).keywords.$draft).toBe(true);
	});
	it.each(["queued", "sending", "accepted", "held", "unknown"])(
		"protects a draft already submitted elsewhere (%s)",
		async (sendState) => {
			const methods: string[] = [];
			const client = {
				has: () => true,
				async call<T>(name: string): Promise<T> {
					methods.push(name);
					if (name === "Email/get")
						return { list: [{ keywords: { $draft: true }, mailboxIds: { drafts: true } }] } as T;
					if (name === "EmailSubmission/query") return { ids: ["earlier"], queryState: "v2" } as T;
					return { list: [{ sendState }] } as T;
				},
			};
			await expect(submit(client, "d", "drafts", "sent", content(me))).rejects.toThrow(/already/);
			await expect(saveDraft(client, "drafts", content(me), "d")).rejects.toThrow(/already/);
			await expect(discard(client, "d", "drafts")).rejects.toThrow(/already/);
			expect(methods.some((name) => name.endsWith("/set"))).toBe(false);
		},
	);
	it.each([
		"timeout",
		"serverFail",
		"serverPartialFail",
		"serverUnavailable",
		"empty",
		"forbiddenToSend",
	])("does not retry %s", async (type) => {
		const requests: unknown[] = [];
		const client = {
			has: () => true,
			async call<T>(name: string, args?: Record<string, unknown>): Promise<T> {
				if (name === "Email/get")
					return { list: [{ keywords: { $draft: true }, mailboxIds: { drafts: true } }] } as T;
				if (name === "EmailSubmission/query") return { ids: [], queryState: "v2" } as T;
				requests.push(args);
				if (type === "timeout") throw new Error("No response");
				if (type === "empty") return {} as T;
				return { notCreated: { send: { type } } } as T;
			},
		};
		const result = submit(client, "d", "drafts", "sent", content(me));
		if (type === "forbiddenToSend") await expect(result).rejects.toThrow(/Saved to Drafts/);
		else await expect(result).rejects.toBeInstanceOf(UnknownSend);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			ifInState: "v2",
			create: { send: { envelope: { mailFrom: { parameters: { HOLDFOR: "10" } } } } },
		});
	});
});

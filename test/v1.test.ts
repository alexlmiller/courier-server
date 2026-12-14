import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { rawKey } from "../src/account/blobs";
import { handleEmail } from "../src/ingest/email";
import { handleIngestBatch } from "../src/ingest/queue";
import type { IngestMessage } from "../src/ingest/types";
import { buildEmail, parseEmail } from "../src/mailcore";

const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/thread-notes",
	"https://alexmiller.net/jmap/settings",
	"https://alexmiller.net/jmap/snooze",
	"https://alexmiller.net/jmap/apns",
];
const ACCOUNT = "alex";

type Args = Record<string, unknown>;
type Responses = [string, Record<string, unknown>, string][];

async function jmap(methodCalls: unknown[]): Promise<Responses> {
	const res = await exports.default.fetch(
		new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ using: USING, methodCalls }),
		}),
	);
	expect(res.status).toBe(200);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function result(responses: Responses, callId: string, name?: string): Record<string, unknown> {
	const r = responses.find((x) => x[2] === callId && (!name || x[0] === name));
	if (!r) throw new Error(`no response ${callId}`);
	if (r[0] === "error") throw new Error(`method error ${JSON.stringify(r[1])}`);
	return r[1];
}

function fakeMessage(raw: string, from: string, to: string): ForwardableEmailMessage {
	const bytes = new TextEncoder().encode(raw);
	const forwarded: string[] = [];
	return {
		from,
		to,
		raw: new Response(bytes).body as ReadableStream<Uint8Array>,
		rawSize: bytes.length,
		headers: new Headers({ "authentication-results": "mx.cloudflare.net; dmarc=pass" }),
		canBeForwarded: true,
		setReject() {},
		async forward(rcpt: string) {
			forwarded.push(rcpt);
			return { messageId: "fwd" };
		},
		async reply() {
			return { messageId: "reply" };
		},
	} as unknown as ForwardableEmailMessage;
}

/** Delivers a message through email() and the queue consumer, like production. */
async function deliver(raw: string): Promise<string> {
	const sent: IngestMessage[] = [];
	const queueEnv = {
		...env,
		INGEST_QUEUE: {
			async send(m: IngestMessage) {
				sent.push(m);
			},
		},
	} as unknown as Env;
	const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
	await handleEmail(fakeMessage(raw, "ann@example.com", "alex@household.test"), queueEnv, ctx);
	expect(sent).toHaveLength(1);
	const msg = sent[0] as IngestMessage;
	let acked = false;
	const batch = {
		queue: "cf-mail-ingest",
		messages: [
			{
				id: "1",
				timestamp: new Date(),
				attempts: 1,
				body: msg,
				ack: () => (acked = true),
				retry: () => {},
			},
		],
		ackAll() {},
		retryAll() {},
	} as unknown as MessageBatch<IngestMessage>;
	await handleIngestBatch(batch, env, ctx);
	// Redelivery of the same queue message must not create a second Email.
	await handleIngestBatch(batch, env, ctx);
	expect(acked).toBe(true);
	return msg.receiptId;
}

const INBOUND = [
	"From: Ann <ann@example.com>",
	"To: alex@household.test",
	"Subject: Lunch on Tuesday?",
	"Message-ID: <lunch-1@example.com>",
	"Date: Sat, 05 Dec 2026 10:00:00 +0000",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Are you free for lunch on Tuesday? The new ramen place.",
	"",
].join("\r\n");

describe("mailcore in workerd", () => {
	it("builds and parses MIME", () => {
		const raw = buildEmail({
			messageId: "x@household.test",
			from: [{ name: "Alex", email: "alex@household.test" }],
			to: [{ name: null, email: "ann@example.com" }],
			subject: "Hello",
			sentAt: 1_796_464_800,
			textBody: "Hi Ann",
		});
		const parsed = parseEmail(raw);
		expect(parsed.subject).toBe("Hello");
		expect(parsed.messageId).toEqual(["x@household.test"]);
		expect(parsed.searchText).toContain("Hi Ann");
	});
});

describe("JMAP v1 slice", () => {
	it("requires a bearer token", async () => {
		const res = await exports.default.fetch(new Request("https://mail.test/jmap/session"));
		expect(res.status).toBe(401);
		const ok = await exports.default.fetch(
			new Request("https://mail.test/.well-known/jmap", { headers: AUTH }),
		);
		const session = (await ok.json()) as {
			primaryAccounts: Record<string, string>;
			apiUrl: string;
		};
		expect(session.primaryAccounts["urn:ietf:params:jmap:mail"]).toBe(ACCOUNT);
		expect(session.apiUrl).toBe("https://mail.test/jmap/api");
	});

	it("receives, reads, flags, replies, sends and records the Sent copy", async () => {
		const receiptId = await deliver(INBOUND);

		// Receipt record is in R2 before acceptance.
		expect(await env.BLOBS.get(`receipt/${receiptId}.json`)).not.toBeNull();

		let r = await jmap([
			["Mailbox/get", { accountId: ACCOUNT, ids: null }, "m"],
			[
				"Email/query",
				{
					accountId: ACCOUNT,
					filter: { inMailbox: "#inbox", text: "ramen" },
					sort: [{ property: "receivedAt", isAscending: false }],
					calculateTotal: true,
				},
				"q0",
			],
		]);
		const mailboxes = result(r, "m").list as {
			id: string;
			role: string | null;
			totalEmails: number;
			unreadEmails: number;
		}[];
		const inbox = mailboxes.find((m) => m.role === "inbox");
		const drafts = mailboxes.find((m) => m.role === "drafts");
		const sent = mailboxes.find((m) => m.role === "sent");
		expect(inbox?.totalEmails).toBe(1);
		expect(inbox?.unreadEmails).toBe(1);

		r = await jmap([
			[
				"Email/query",
				{
					accountId: ACCOUNT,
					filter: { inMailbox: inbox?.id, text: "ramen" },
					calculateTotal: true,
				},
				"q",
			],
			[
				"Email/get",
				{
					accountId: ACCOUNT,
					"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
					properties: [
						"subject",
						"from",
						"threadId",
						"bodyValues",
						"textBody",
						"keywords",
						"messageId",
					],
					fetchTextBodyValues: true,
				},
				"g",
			],
		]);
		expect(result(r, "q").total).toBe(1);
		const email = (result(r, "g").list as Record<string, unknown>[])[0] as {
			id: string;
			threadId: string;
			subject: string;
			textBody: { partId: string }[];
			bodyValues: Record<string, { value: string }>;
		};
		expect(email.subject).toBe("Lunch on Tuesday?");
		expect(email.bodyValues[email.textBody[0]?.partId ?? ""]?.value).toContain("ramen place");
		const emailState = result(r, "g").state as string;

		// Mark read, then the change shows up in Email/changes and the unread count drops.
		r = await jmap([
			[
				"Email/set",
				{ accountId: ACCOUNT, update: { [email.id]: { "keywords/$seen": true } } },
				"s",
			],
			["Email/changes", { accountId: ACCOUNT, sinceState: emailState }, "c"],
			["Mailbox/get", { accountId: ACCOUNT, ids: [inbox?.id], properties: ["unreadEmails"] }, "m2"],
		]);
		expect(result(r, "c").updated).toEqual([email.id]);
		expect((result(r, "m2").list as { unreadEmails: number }[])[0]?.unreadEmails).toBe(0);

		// A note on the thread.
		r = await jmap([
			[
				"ThreadNote/set",
				{
					accountId: ACCOUNT,
					create: { n1: { threadId: email.threadId, body: "Ask about Thursday instead" } },
				},
				"n",
			],
		]);
		expect(
			(result(r, "n").created as Record<string, { anchorEmailIds: string[] }>).n1?.anchorEmailIds,
		).toEqual([email.id]);

		// Reply: create the draft and submit it with a 60 s hold, destroying the draft on success.
		const identities = result(await jmap([["Identity/get", { accountId: ACCOUNT }, "i"]]), "i")
			.list as { id: string; email: string }[];
		expect(identities[0]?.email).toBe("alex@household.test");
		r = await jmap([
			[
				"Email/set",
				{
					accountId: ACCOUNT,
					create: {
						draft: {
							mailboxIds: { [drafts?.id as string]: true },
							keywords: { $draft: true, $seen: true },
							from: [{ name: "Alex", email: "alex@household.test" }],
							to: [{ name: "Ann", email: "ann@example.com" }],
							subject: "Re: Lunch on Tuesday?",
							inReplyTo: ["lunch-1@example.com"],
							references: ["lunch-1@example.com"],
							bodyValues: { t: { value: "Tuesday works. Noon?" } },
							textBody: [{ partId: "t", type: "text/plain" }],
						},
					},
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{
					accountId: ACCOUNT,
					create: {
						send: {
							identityId: identities[0]?.id,
							emailId: "#draft",
							envelope: {
								mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "60" } },
								rcptTo: [{ email: "ann@example.com", parameters: null }],
							},
						},
					},
					onSuccessDestroyEmail: ["#send"],
				},
				"sub",
			],
		]);
		const draft = (result(r, "d").created as Record<string, { id: string; threadId: string }>)
			.draft;
		expect(draft?.threadId).toBe(email.threadId);
		const submission = (
			result(r, "sub", "EmailSubmission/set").created as Record<
				string,
				{ id: string; undoStatus: string }
			>
		).send;
		expect(submission?.undoStatus).toBe("pending");
		// The implicit Email/set response: the draft was destroyed immediately (RFC 8621 7.5).
		expect(result(r, "sub", "Email/set").destroyed).toEqual([draft?.id]);

		// Release the held send: move it to now, run the alarm, check it was accepted.
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT));
		await runInDurableObject(stub, async (_i: AccountDO, state) => {
			state.storage.sql.exec("UPDATE job SET due_at = 0 WHERE kind = 'send'");
			state.storage.sql.exec("UPDATE outbox SET send_at = 0");
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);

		r = await jmap([
			["EmailSubmission/get", { accountId: ACCOUNT, ids: [submission?.id] }, "sg"],
			["Email/query", { accountId: ACCOUNT, filter: { inMailbox: sent?.id } }, "sq"],
			[
				"Email/get",
				{
					accountId: ACCOUNT,
					"#ids": { resultOf: "sq", name: "Email/query", path: "/ids" },
					properties: ["threadId", "keywords", "subject"],
				},
				"sget",
			],
		]);
		const sub = (
			result(r, "sg").list as { sendState: string; undoStatus: string; sendError: string | null }[]
		)[0];
		expect(sub?.sendError ?? null).toBeNull();
		expect(sub?.sendState).toBe("accepted");
		expect(sub?.undoStatus).toBe("final");
		const sentCopy = (
			result(r, "sget").list as {
				threadId: string;
				keywords: Record<string, boolean>;
				subject: string;
			}[]
		)[0];
		expect(sentCopy?.subject).toBe("Re: Lunch on Tuesday?");
		expect(sentCopy?.threadId).toBe(email.threadId);
		expect(sentCopy?.keywords.$seen).toBe(true);
	});

	it("cancels a held send and refuses to cancel twice", async () => {
		const ids = result(
			await jmap([
				["Identity/get", { accountId: ACCOUNT }, "i"],
				["Mailbox/query", { accountId: ACCOUNT, filter: { role: "drafts" } }, "mq"],
			]),
			"mq",
		).ids as string[];
		const identity = (
			result(await jmap([["Identity/get", { accountId: ACCOUNT }, "i"]]), "i").list as {
				id: string;
			}[]
		)[0];
		const r = await jmap([
			[
				"Email/set",
				{
					accountId: ACCOUNT,
					create: {
						d: {
							mailboxIds: { [ids[0] as string]: true },
							from: [{ email: "alex@household.test" }],
							to: [{ email: "bob@example.com" }],
							subject: "later",
							bodyValues: { t: { value: "x" } },
							textBody: [{ partId: "t" }],
						},
					},
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{
					accountId: ACCOUNT,
					create: {
						s: {
							identityId: identity?.id,
							emailId: "#d",
							envelope: {
								mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "600" } },
								rcptTo: [{ email: "bob@example.com", parameters: null }],
							},
						},
					},
				},
				"s",
			],
		]);
		const sid = (result(r, "s").created as Record<string, { id: string }>).s?.id as string;
		const c1 = await jmap([
			[
				"EmailSubmission/set",
				{ accountId: ACCOUNT, update: { [sid]: { undoStatus: "canceled" } } },
				"c",
			],
		]);
		expect(result(c1, "c").updated).toEqual({ [sid]: null });
		const c2 = await jmap([
			[
				"EmailSubmission/set",
				{ accountId: ACCOUNT, update: { [sid]: { undoStatus: "canceled" } } },
				"c",
			],
		]);
		expect((result(c2, "c").notUpdated as Record<string, { type: string }>)[sid]?.type).toBe(
			"cannotUnsend",
		);
	});

	it("never re-delivers a receipt the user deleted", async () => {
		const receiptId = await deliver(INBOUND.replace("lunch-1@", "lunch-2@"));
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT));
		const emailId = await runInDurableObject(stub, async (_i: AccountDO, state) => {
			return state.storage.sql
				.exec<{ id: string }>("SELECT id FROM email WHERE receipt_id = ?", receiptId)
				.one().id;
		});
		await jmap([["Email/set", { accountId: ACCOUNT, destroy: [emailId] }, "x"]]);
		// A restore re-drives receipts it can't account for. The tombstone must win.
		await runInDurableObject(stub, async (_i: AccountDO, state) => {
			state.storage.sql.exec(
				"UPDATE receipt SET status = 'received', email_id = NULL WHERE id = ?",
				receiptId,
			);
		});
		const out = await stub.ingest(receiptId, parseEmail(new TextEncoder().encode(INBOUND)));
		expect(out.emailId).toBeNull();
		const remaining = await runInDurableObject(stub, async (_i: AccountDO, state) => {
			return state.storage.sql
				.exec<{ n: number }>("SELECT COUNT(*) AS n FROM email WHERE receipt_id = ?", receiptId)
				.one().n;
		});
		expect(remaining).toBe(0);
	});

	it("rejects an expired state with cannotCalculateChanges", async () => {
		const r = await jmap([["Email/changes", { accountId: ACCOUNT, sinceState: "old-1" }, "c"]]);
		expect(r[0]?.[0]).toBe("error");
		expect(r[0]?.[1].type).toBe("cannotCalculateChanges");
	});
});

describe("shadow mode", () => {
	it("accepts mail from another Email Worker over the Ingest entrypoint", async () => {
		const raw = new TextEncoder().encode(INBOUND.replace("lunch-1@", "lunch-shadow@"));
		const { receiptId } = await exports.Ingest.deliver({
			raw: raw.buffer as ArrayBuffer,
			mailFrom: "ann@example.com",
			rcptTo: "alex@household.test",
			worker: "deliver-to-alex",
			authResults: "mx.cloudflare.net; dmarc=pass",
		});
		expect(await env.BLOBS.head(rawKey(receiptId))).not.toBeNull();
	});

	it("refuses to send when SEND_ENABLED is not true", async () => {
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT));
		await runInDurableObject(stub, (instance: AccountDO) => {
			(instance as unknown as { env: Env }).env = {
				...env,
				SEND_ENABLED: "false",
			} as unknown as Env;
		});
		const identity = (
			result(await jmap([["Identity/get", { accountId: ACCOUNT }, "i"]]), "i").list as {
				id: string;
			}[]
		)[0];
		const r = await jmap([
			[
				"EmailSubmission/set",
				{
					accountId: ACCOUNT,
					create: { s: { identityId: identity?.id, emailId: "nope" } },
				},
				"s",
			],
		]);
		expect((result(r, "s").notCreated as Record<string, { type: string }>).s?.type).toBe(
			"forbiddenToSend",
		);
		await runInDurableObject(stub, (instance: AccountDO) => {
			(instance as unknown as { env: Env }).env = env;
		});
	});
});

describe("outbound extension", () => {
	it("returns the original submission for a repeated idempotency key", async () => {
		const drafts = (
			result(
				await jmap([["Mailbox/query", { accountId: ACCOUNT, filter: { role: "drafts" } }, "q"]]),
				"q",
			).ids as string[]
		)[0] as string;
		const identityId = (
			result(await jmap([["Identity/get", { accountId: ACCOUNT }, "i"]]), "i").list as {
				id: string;
			}[]
		)[0]?.id;
		const submit = (emailId: string) => [
			"EmailSubmission/set",
			{
				accountId: ACCOUNT,
				create: {
					s: {
						identityId,
						emailId,
						idempotencyKey: "send-once-1",
						envelope: {
							mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "600" } },
							rcptTo: [{ email: "bob@example.com", parameters: null }],
						},
					},
				},
				onSuccessDestroyEmail: ["#s"],
			},
			"s",
		];
		const first = await jmap([
			[
				"Email/set",
				{
					accountId: ACCOUNT,
					create: {
						d: {
							mailboxIds: { [drafts]: true },
							from: [{ email: "alex@household.test" }],
							to: [{ email: "bob@example.com" }],
							subject: "once",
							bodyValues: { t: { value: "x" } },
							textBody: [{ partId: "t" }],
						},
					},
				},
				"d",
			],
			submit("#d"),
		]);
		const original = (result(first, "s", "EmailSubmission/set").created as Record<string, Args>).s;
		// The retry names a draft that the first request already destroyed.
		const again = await jmap([submit("gone")]);
		const repeat = (result(again, "s", "EmailSubmission/set").created as Record<string, Args>).s;
		expect(repeat?.id).toBe(original?.id);
		// onSuccessDestroyEmail doesn't run again.
		expect(again.find((r) => r[0] === "Email/set")?.[1].destroyed ?? []).toEqual([]);
		const got = result(
			await jmap([["EmailSubmission/get", { accountId: ACCOUNT, ids: [original?.id] }, "g"]]),
			"g",
		).list as Args[];
		expect(got[0]?.idempotencyKey).toBe("send-once-1");
		expect(got[0]?.sentEmailId).toBeNull();

		// Cancel and destroy it: the key still protects against a resend.
		const gone = await jmap([
			[
				"EmailSubmission/set",
				{ accountId: ACCOUNT, update: { [original?.id as string]: { undoStatus: "canceled" } } },
				"c",
			],
			["EmailSubmission/set", { accountId: ACCOUNT, destroy: [original?.id] }, "x"],
		]);
		expect(result(gone, "x").destroyed).toEqual([original?.id]);
		const third = await jmap([submit("gone")]);
		const after = (result(third, "s", "EmailSubmission/set").created as Record<string, Args>).s;
		expect(after?.id).toBe(original?.id);
		expect(after?.undoStatus).toBe("final");
		const ids = result(await jmap([["EmailSubmission/query", { accountId: ACCOUNT }, "q"]]), "q")
			.ids as string[];
		expect(ids).not.toContain(original?.id);
	});
});

describe("settings and snooze", () => {
	it("syncs settings with one object per key", async () => {
		const r = await jmap([
			[
				"Setting/set",
				{
					accountId: ACCOUNT,
					create: { a: { key: "lanes", value: [{ name: "GitHub", from: "github.com" }] } },
				},
				"s",
			],
			["Setting/set", { accountId: ACCOUNT, create: { b: { key: "lanes", value: 1 } } }, "dup"],
			["Setting/query", { accountId: ACCOUNT, filter: { key: "lanes" } }, "q"],
		]);
		const id = (result(r, "s").created as Record<string, { id: string }>).a?.id;
		expect((result(r, "dup").notCreated as Record<string, { type: string }>).b?.type).toBe(
			"alreadyExists",
		);
		expect(result(r, "q").ids).toEqual([id]);
		const state = result(await jmap([["Setting/get", { accountId: ACCOUNT, ids: [] }, "g"]]), "g")
			.state as string;
		await jmap([
			["Setting/set", { accountId: ACCOUNT, update: { [id as string]: { value: [] } } }, "u"],
		]);
		const ch = result(
			await jmap([["Setting/changes", { accountId: ACCOUNT, sinceState: state }, "c"]]),
			"c",
		);
		expect(ch.updated).toEqual([id]);
		const bad = await jmap([
			["Setting/set", { accountId: ACCOUNT, update: { [id as string]: { key: "other" } } }, "k"],
		]);
		expect(Object.keys(result(bad, "k").notUpdated as Args)).toEqual([id]);
	});

	it("snoozes a thread until a reply or the time, then returns it to the Inbox", async () => {
		await deliver(
			INBOUND.replace("lunch-1@", "snooze-1@").replace("Lunch on Tuesday?", "Snooze me"),
		);
		const find = async () =>
			(
				result(
					await jmap([
						["Email/query", { accountId: ACCOUNT, filter: { subject: "Snooze me" } }, "q"],
						[
							"Email/get",
							{
								accountId: ACCOUNT,
								"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
								properties: ["threadId", "mailboxIds"],
							},
							"g",
						],
					]),
					"g",
				).list as { id: string; threadId: string; mailboxIds: Record<string, boolean> }[]
			)[0];
		const boxes = result(await jmap([["Mailbox/get", { accountId: ACCOUNT, ids: null }, "m"]]), "m")
			.list as { id: string; role: string | null }[];
		const inbox = boxes.find((b) => b.role === "inbox")?.id as string;
		const email = await find();
		const snooze = async (until: string) =>
			(
				result(
					await jmap([
						[
							"Snooze/set",
							{ accountId: ACCOUNT, create: { z: { threadId: email?.threadId, until } } },
							"z",
						],
					]),
					"z",
				).created as Record<string, { id: string; returnOnReply: boolean }>
			).z;
		const first = await snooze(new Date(Date.now() + 86_400_000).toISOString());
		expect(first?.returnOnReply).toBe(true);
		expect((await find())?.mailboxIds[inbox]).toBeUndefined();

		// A reply in the thread returns it.
		await deliver(
			INBOUND.replace("lunch-1@", "snooze-2@").replace(
				"Subject: Lunch on Tuesday?",
				"Subject: Re: Snooze me\r\nIn-Reply-To: <snooze-1@example.com>",
			),
		);
		expect((await find())?.mailboxIds[inbox]).toBe(true);
		const gone = result(
			await jmap([["Snooze/get", { accountId: ACCOUNT, ids: [first?.id] }, "g"]]),
			"g",
		);
		expect(gone.notFound).toEqual([first?.id]);

		// The time returns it too.
		await snooze(new Date(Date.now() + 60_000).toISOString());
		expect((await find())?.mailboxIds[inbox]).toBeUndefined();
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT));
		await runInDurableObject(stub, async (_i: AccountDO, state) => {
			state.storage.sql.exec(
				"UPDATE job SET due_at = 0 WHERE kind = 'unsnooze' AND state = 'pending'",
			);
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub);
		expect((await find())?.mailboxIds[inbox]).toBe(true);

		// A thread with nothing in the Inbox: the snooze is a reminder. It moves nothing, and at
		// its time the newest message goes to the Inbox.
		const all = async () =>
			result(
				await jmap([
					["Email/query", { accountId: ACCOUNT, filter: { subject: "Snooze me" } }, "q"],
					[
						"Email/get",
						{
							accountId: ACCOUNT,
							"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
							properties: ["receivedAt", "mailboxIds"],
						},
						"g",
					],
				]),
				"g",
			).list as { id: string; receivedAt: string; mailboxIds: Record<string, boolean> }[];
		const archive = boxes.find((b) => b.role === "archive")?.id as string;
		await jmap([
			[
				"Email/set",
				{
					accountId: ACCOUNT,
					update: Object.fromEntries(
						(await all()).map((e) => [e.id, { mailboxIds: { [archive]: true } }]),
					),
				},
				"a",
			],
		]);
		const reminder = (await snooze(new Date(Date.now() + 60_000).toISOString())) as
			| { reminder?: boolean }
			| undefined;
		expect(reminder?.reminder).toBe(true);
		expect((await all()).every((e) => e.mailboxIds[archive] && !e.mailboxIds[inbox])).toBe(true);
		await runInDurableObject(stub, async (_i: AccountDO, state) => {
			state.storage.sql.exec(
				"UPDATE job SET due_at = 0 WHERE kind = 'unsnooze' AND state = 'pending'",
			);
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub);
		const back = await all();
		expect(back.filter((e) => e.mailboxIds[inbox]).length).toBe(1);
		expect(back.every((e) => e.mailboxIds[archive])).toBe(true);
	});
});

describe("push", () => {
	it("registers devices and queues alerts only for codes, contacts and overrides", async () => {
		const reg = await jmap([
			[
				"PushDevice/set",
				{
					accountId: ACCOUNT,
					create: {
						ok: { deviceToken: "cd".repeat(32), bundleId: "net.alexmiller.courier" },
						bad: { deviceToken: "not-hex", bundleId: "x" },
					},
				},
				"d",
			],
		]);
		const d = result(reg, "d");
		expect((d.created as Record<string, Args>).ok?.environment).toBe("production");
		expect(Object.keys(d.notCreated as Args)).toEqual(["bad"]);

		const alerts = async () => {
			const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT));
			return runInDurableObject(stub, (_i: AccountDO, state) =>
				state.storage.sql
					.exec<{ payload: string }>("SELECT payload FROM job WHERE kind = 'alert'")
					.toArray()
					.map((r) => JSON.parse(r.payload).kind as string),
			);
		};
		const before = (await alerts()).length;
		// Alerts need a From that passes DMARC.
		const msg = (id: string, from: string, subject: string, extra = "", dmarc = "pass") =>
			INBOUND.replace("lunch-1@", `${id}@`)
				.replace(
					"From: Ann <ann@example.com>",
					`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=${dmarc} header.from=${from.split("@")[1]}\r\nFrom: <${from}>${extra}`,
				)
				.replace("Subject: Lunch on Tuesday?", `Subject: ${subject}`);
		await deliver(
			msg("push-1", "news@shop.example", "Big sale", "\r\nList-Id: <deals.shop.example>"),
		);
		await deliver(msg("push-2", "noreply@bank.example", "Your sign-in code is 552211"));
		// An earlier test's send to ann@example.com was accepted, so she's a contact. Bob's send was
		// canceled: he isn't.
		await deliver(msg("push-3", "ann@example.com", "Dinner"));
		await deliver(msg("push-8", "bob@example.com", "Dinner"));
		await deliver(msg("push-4", "stranger@example.net", "Hello"));
		// A forged contact or code doesn't alert.
		await deliver(msg("push-6", "ann@example.com", "Dinner?", "", "fail"));
		await deliver(msg("push-7", "noreply@bank.example", "Security code 2026", "", "none"));
		await jmap([
			[
				"Setting/set",
				{
					accountId: ACCOUNT,
					create: { o: { key: "alerts.senderOverrides", value: { "@example.net": "alert" } } },
				},
				"s",
			],
		]);
		await deliver(msg("push-5", "stranger@example.net", "Hello again"));
		expect((await alerts()).slice(before)).toEqual(["code", "contact", "override"]);
	});
});

// Review round 11, sending: handoff (revocations, idempotency, draining requests, sends in
// transport, activation), Sent copy problems and recipients, SMTP reply classes, OAuth refresh,
// mark_spam's block, MCP refusals, /jmap/ws and PushDevice tokens.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { runSend, runSentCopy, type SendDeps, type SmtpDeps } from "../src/account/outbound";
import { isQuotaReply, type SmtpSocket } from "../src/account/smtp";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { getState, setState } from "../src/backup/journal";
import { tokenExchange } from "../src/mcp/oauth";
import { type Authenticator, addPasskey } from "./helpers";

type Args = Record<string, unknown>;
type Responses = [string, Args, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/apns",
	"https://alexmiller.net/jmap/audit",
];
const OWNER = { kind: "owner" } as const;
type Internals = { env: Env };
const internals = (i: AccountDO) => i as unknown as Internals;

async function jmap(object: string, methodCalls: unknown[], actor: Args = OWNER) {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, actor as never);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Args {
	const hit = r.find(([n, , c]) => c === id && n !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

async function boxes(object: string) {
	const r = await jmap(object, [
		["Identity/get", { accountId: "alex" }, "i"],
		["Mailbox/get", { accountId: "alex", ids: null }, "m"],
	]);
	const list = pick(r, "m").list as { id: string; role: string | null }[];
	const identities = pick(r, "i").list as { id: string; email: string }[];
	return {
		identityId: identities.find((i) => i.email === "alex@household.test")?.id as string,
		drafts: list.find((b) => b.role === "drafts")?.id as string,
	};
}

const draft = (drafts: string, subject = "Round 11") => ({
	mailboxIds: { [drafts]: true },
	from: [{ email: "alex@household.test" }],
	to: [{ email: "ann@example.com" }],
	subject,
	bodyValues: { b: { value: "Hi" } },
	textBody: [{ partId: "b", type: "text/plain" }],
});

/** A finalized quarantined restore, ready to be activated or to take handed-off state. */
async function quarantine(name: string, devices: [string, string][] = []) {
	await runInDurableObject(namedStub(env, name), async (_i: AccountDO, state) => {
		const sql = state.storage.sql;
		setState(sql, "mode", "quarantine");
		setState(sql, "self", name);
		setState(sql, "finalized", 1);
		setState(sql, "redrive_from", Date.now());
		for (const [id, grant] of devices)
			sql.exec(
				"INSERT INTO x_object (type, id, data, created, updated) VALUES ('PushDevice', ?, ?, 0, 0)",
				id,
				JSON.stringify({ grantId: grant }),
			);
	});
}

/** Makes `instance`'s R2 puts wait until the returned release() is called. */
function holdPuts(instance: AccountDO) {
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let entered = () => {};
	const waiting = new Promise<void>((resolve) => {
		entered = resolve;
	});
	internals(instance).env = {
		...env,
		BLOBS: new Proxy(env.BLOBS, {
			get(target, prop) {
				if (prop === "put")
					return async (...a: unknown[]) => {
						entered();
						await gate;
						return (target.put as (...b: unknown[]) => unknown).apply(target, a);
					};
				const v = Reflect.get(target, prop);
				return typeof v === "function" ? v.bind(target) : v;
			},
		}),
	};
	return {
		waiting,
		release: () => {
			release();
			internals(instance).env = env;
		},
	};
}

const createDraft = (instance: AccountDO, drafts: string, subject: string) =>
	instance.jmap(
		{
			using: USING,
			methodCalls: [
				["Email/set", { accountId: "alex", create: { a: draft(drafts, subject) } }, "s"],
			],
		},
		OWNER,
	);

describe("Codex P1-5, P1-6: handoff", () => {
	it("drains an admitted write, refuses new ones, and hands revocations to the target", async () => {
		const from = "r11-handoff";
		const to = "r11-handoff-next";
		const { drafts } = await boxes(from);
		await quarantine(to, [
			["pd-old", "g-old"],
			["pd-during", "g-during"],
			["pd-after", "g-after"],
			["pd-live", "g-live"],
		]);
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			// Revoked here only: the provider still lists the grant, and no journal shipped it.
			await instance.revokeGrant("g-old");
			const held = holdPuts(instance);
			const first = createDraft(instance, drafts, "admitted before the fence");
			await held.waiting;
			const fencing = instance.fence(to, 0, 5_000);
			// New writes are refused before any method runs; reads still run.
			const refused = await createDraft(instance, drafts, "after the fence began");
			expect(refused.status).toBe(503);
			const read = await instance.jmap(
				{ using: USING, methodCalls: [["Mailbox/get", { accountId: "alex", ids: null }, "m"]] },
				OWNER,
			);
			expect(read.status).toBe(200);
			// A revocation while the fence drains is recorded here and handed over.
			await instance.revokeGrant("g-during");
			expect(getState(sql, "mode")).toBeUndefined();
			held.release();
			// The admitted request ran wholly here and succeeded.
			const done = await first;
			expect(done.status).toBe(200);
			expect(JSON.parse(done.body).methodResponses[0][1].created.a.id).toBeTypeOf("string");
			expect(await fencing).toEqual({ sending: [], handedOver: [] });
			expect(getState(sql, "mode")).toBe("fenced");
			// One after the fence goes to the target.
			await instance.revokeGrant("g-after");
			expect(await instance.grantActive("g-old")).toBe(false);
			expect(await instance.grantActive("g-live")).toBe(true);
		});
		await runInDurableObject(namedStub(env, to), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			const revoked = sql
				.exec<{ g: string }>("SELECT grant_id AS g FROM revoked_grant ORDER BY grant_id")
				.toArray()
				.map((r) => r.g);
			expect(revoked).toEqual(["g-after", "g-during", "g-old"]);
			// The provider's list lags: every grant is still in it.
			await instance.activate(["g-old", "g-during", "g-after", "g-live"]);
			const left = sql
				.exec<{ id: string }>("SELECT id FROM x_object WHERE type = 'PushDevice'")
				.toArray()
				.map((r) => r.id);
			expect(left).toEqual(["pd-live"]);
		});
	});

	it("fences nothing while an admitted write is still running", async () => {
		const from = "r11-drain";
		const { drafts } = await boxes(from);
		await quarantine("r11-drain-next");
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const held = holdPuts(instance);
			const first = createDraft(instance, drafts, "slow");
			await held.waiting;
			await expect(instance.fence("r11-drain-next", 0, 20)).rejects.toThrow(/still running/);
			expect(getState(state.storage.sql, "mode")).toBeUndefined();
			// Admission reopened.
			held.release();
			expect((await first).status).toBe(200);
			expect((await createDraft(instance, drafts, "again")).status).toBe(200);
			await instance.fence("r11-drain-next", 0, 20);
			expect(getState(state.storage.sql, "mode")).toBe("fenced");
		});
	});

	it("hands recent idempotency keys over, so a retried send is a repeat on the target", async () => {
		const from = "r11-idem";
		const to = "r11-idem-next";
		await quarantine(to);
		const now = Date.now();
		await runInDurableObject(namedStub(env, to), async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES ('k-old', 's-old', 't', ?, ?)",
				now - 3_600_000,
				now - 3_600_000,
			);
		});
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			for (const [key, at] of [
				["k-ancient", now - 30 * 86_400_000],
				["k-new", now],
			] as const)
				state.storage.sql.exec(
					"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES (?, ?, 't', ?, ?)",
					key,
					`s-${key}`,
					at,
					at,
				);
			await instance.fence(to, 0);
		});
		const target = namedStub(env, to);
		expect(await target.submissionForKeys(["k-new"])).toMatchObject({ submissionId: "s-k-new" });
		// Older than the target's own newest row less an hour: the target has it from the journal.
		expect(await target.submissionForKeys(["k-ancient"])).toBeNull();
	});

	it("activation starts a new generation: an earlier rollback no longer answers /unfence", async () => {
		const name = "r11-gen";
		await quarantine(name);
		await runInDurableObject(namedStub(env, name), async (instance: AccountDO) => {
			await instance.fence("r11-gen-other", 0);
			await instance.unfence(name);
			await instance.unfence(name);
			await instance.activate();
			await expect(instance.unfence(name)).rejects.toThrow(/not fenced/);
		});
	});
});

describe("Codex P2, agy P2-2: Sent copy problems", () => {
	const insert = (sql: SqlStorage, id: string, jobId: number) => {
		sql.exec(
			`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
			VALUES (?, 'e', 'i', 'b', '{}', 't', 0, 'accepted', 0)`,
			id,
		);
		sql.exec(
			"INSERT INTO job (id, kind, due_at, payload, state, last_error) VALUES (?, 'sentcopy', 0, ?, 'dead', 'R2 down')",
			jobId,
			JSON.stringify({ submissionId: id }),
		);
	};

	it("alerts each submission's dead job once, whatever order jobs die in", async () => {
		await runInDurableObject(namedStub(env, "r11-copies"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			insert(sql, "sb", 11);
			const first = (await instance.tick()).sentCopies ?? [];
			expect(first.map((p) => p.submissionId)).toEqual(["sb"]);
			await instance.markSentCopiesAlerted(first);
			expect((await instance.tick()).sentCopies).toEqual([]);
			// A lower job id that dies later is still alerted.
			insert(sql, "sa", 10);
			expect(((await instance.tick()).sentCopies ?? []).map((p) => p.submissionId)).toEqual(["sa"]);
		});
	});

	it("pages the list and resolves a problem beyond the first page", async () => {
		await runInDurableObject(
			namedStub(env, "r11-copies-many"),
			async (instance: AccountDO, state) => {
				const sql = state.storage.sql;
				for (let n = 0; n < 205; n++) insert(sql, `s${String(n).padStart(4, "0")}`, 1000 + n);
				const page = await instance.listSentCopyProblems();
				expect(page.problems).toHaveLength(200);
				expect(page.next).toBe("s0199");
				const rest = await instance.listSentCopyProblems(page.next as string);
				expect(rest.problems.map((p) => p.submissionId)).toEqual([
					"s0200",
					"s0201",
					"s0202",
					"s0203",
					"s0204",
				]);
				expect(rest.next).toBeNull();
				expect(await instance.resolveSentCopy("s0204", "discard")).toBe(true);
			},
		);
	});
});

const svc = () =>
	({
		send: async () => ({ messageId: "<cf-r11@cf>" }),
	}) as unknown as SendEmail;
const deps = (store: Store): SendDeps => ({
	store,
	bucket: env.BLOBS,
	email: svc(),
	sendEnabled: true,
});

describe("Codex P2, agy P3-6: the Sent copy", () => {
	it("shows the envelope's recipients, and keeps the thread and its Snooze", async () => {
		const object = "r11-sentcopy";
		const { identityId, drafts } = await boxes(object);
		const r = await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					create: {
						a: {
							...draft(drafts),
							cc: [{ email: "cy@example.com" }],
							bcc: [{ email: "dee@example.com" }],
						},
					},
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						s: {
							identityId,
							emailId: "#a",
							envelope: {
								mailFrom: { email: "alex@household.test", parameters: null },
								rcptTo: [
									{ email: "bob@example.com", parameters: null },
									{ email: "cy@example.com", parameters: null },
								],
							},
						},
					},
				},
				"s",
			],
		]);
		const emailId = (pick(r, "d").created as Record<string, { id: string; threadId: string }>).a
			?.id as string;
		const submissionId = (pick(r, "s").created as Record<string, { id: string }>).s?.id as string;
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const thread = store.one<{ t: string }>(
				"SELECT thread_id AS t FROM email WHERE id = ?",
				emailId,
			)?.t as string;
			state.storage.sql.exec(
				"INSERT INTO x_object (type, id, data, created, updated) VALUES ('Snooze', 'sn-r11', ?, 0, 0)",
				JSON.stringify({ threadId: thread, until: "2030-01-01T00:00:00Z" }),
			);
			expect(await runSend(deps(store), submissionId)).toBe(true);
			await runSentCopy(deps(store), submissionId);
			expect(store.one("SELECT 1 AS x FROM thread WHERE id = ?", thread)).toBeTruthy();
			expect(store.one("SELECT 1 AS x FROM x_object WHERE id = 'sn-r11'")).toBeTruthy();
		});
		const copy = await runInDurableObject(namedStub(env, object), async (_i, state) =>
			state.storage.sql
				.exec<{ c: string }>("SELECT sent_copy_id AS c FROM outbox WHERE id = ?", submissionId)
				.one(),
		);
		const got = await jmap(object, [
			["Email/get", { accountId: "alex", ids: [copy.c], properties: ["to", "cc", "bcc"] }, "g"],
		]);
		const sent = (pick(got, "g").list as Args[])[0] as Record<string, { email: string }[] | null>;
		expect(sent.to ?? []).toEqual([]);
		expect((sent.cc ?? []).map((a) => a.email)).toEqual(["cy@example.com"]);
		expect((sent.bcc ?? []).map((a) => a.email)).toEqual(["bob@example.com"]);
	});
});

describe("Codex P2: SMTP reply classes", () => {
	it("defers only quota or rate replies; a permanent 5.5.3 fails", () => {
		expect(isQuotaReply({ code: 550, enhanced: "5.5.3", phase: "RCPT TO" })).toBe(false);
		expect(isQuotaReply({ code: 552, enhanced: "5.5.3", phase: "message" })).toBe(false);
		expect(isQuotaReply({ code: 550, enhanced: "5.4.5", phase: "MAIL FROM" })).toBe(true);
		expect(isQuotaReply({ code: 550, enhanced: "5.4.5", phase: "AUTH" })).toBe(false);
		expect(isQuotaReply({ code: 452, enhanced: "4.5.3", phase: "RCPT TO" })).toBe(true);
		expect(isQuotaReply({ code: 421, enhanced: null, phase: "greeting" })).toBe(true);
		// The enhanced code's class must match the reply's.
		expect(isQuotaReply({ code: 550, enhanced: "4.4.5", phase: "MAIL FROM" })).toBe(false);
	});

	it("fails a send the relay refuses with 550 5.5.3", async () => {
		await runInDurableObject(namedStub(env, "r11-smtp"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const raw = new TextEncoder().encode(
				"From: alex@second.test\r\nTo: ann@example.com\r\nSubject: x\r\n\r\nHi\r\n",
			);
			const { writeBlob } = await import("../src/account/blobs");
			const blobId = await writeBlob(env.BLOBS, raw);
			store.run(
				`INSERT INTO outbox (id, email_id, identity_id, envelope, blob_id, state, created_at, send_at, thread_id)
				VALUES ('s-r11-553', 'e', 'i', ?, ?, 'queued', 0, 0, 't')`,
				JSON.stringify({
					mailFrom: { email: "alex@second.test", parameters: null },
					rcptTo: [{ email: "ann@example.com", parameters: null }],
				}),
				blobId,
			);
			const smtp: SmtpDeps = {
				connect: () => relay("550 5.5.3 Too many recipients"),
				secret: () =>
					JSON.stringify({
						host: "smtp.gmail.com",
						port: 465,
						username: "alex@second.test",
						password: "pw",
					}),
				routes: { "alex@second.test": "SMTP_SECONDARY" },
				ehlo: "mail.test",
			};
			expect(await runSend({ ...deps(store), smtp }, "s-r11-553")).toBe(true);
			expect(store.one("SELECT state FROM outbox WHERE id = 's-r11-553'")).toEqual({
				state: "failed",
			});
		});
	});
});

/** An implicit-TLS relay that refuses RCPT TO with `refusal`. */
function relay(refusal: string): SmtpSocket {
	const enc = new TextEncoder();
	let ctl!: ReadableStreamDefaultController<Uint8Array>;
	const readable = new ReadableStream<Uint8Array>({
		start: (c) => {
			ctl = c;
			c.enqueue(enc.encode("220 relay\r\n"));
		},
	});
	let buf = "";
	const writable = new WritableStream<Uint8Array>({
		write: (chunk) => {
			buf += new TextDecoder().decode(chunk);
			for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 2);
				if (line.startsWith("AUTH")) ctl.enqueue(enc.encode("235 ok\r\n"));
				else if (line.startsWith("RCPT")) ctl.enqueue(enc.encode(`${refusal}\r\n`));
				else if (line.startsWith("QUIT")) ctl.enqueue(enc.encode("221 bye\r\n"));
				else ctl.enqueue(enc.encode("250 ok\r\n"));
			}
		},
	});
	return {
		readable,
		writable,
		close: async () => {
			try {
				ctl.close();
			} catch {
				// Already closed.
			}
		},
		startTls: () => {
			throw new Error("implicit TLS");
		},
	};
}

describe("Codex P2: refresh tokens", () => {
	it("refuses a refresh for a grant without offline_access", () => {
		expect(() => tokenExchange({ grantType: "refresh_token" as never, scope: ["jmap"] })).toThrow(
			/offline_access/,
		);
		expect(
			tokenExchange({ grantType: "refresh_token" as never, scope: ["jmap", "offline_access"] }),
		).toBeUndefined();
		expect(tokenExchange({ grantType: "authorization_code" as never, scope: ["mail"] })).toEqual({
			refreshTokenTTL: 0,
		});
	});
});

describe("agy P2-3: mark_spam's block", () => {
	it("refuses a revoked agent", async () => {
		await runInDurableObject(namedStub(env, "r11-block"), async (instance: AccountDO) => {
			await instance.revokeGrant("g-r11-block");
			await expect(
				instance.spamBlock([], "junk", "sender", {
					kind: "agent",
					clientId: "c",
					clientName: "C",
					tool: "mark_spam",
					grantId: "g-r11-block",
				}),
			).rejects.toThrow(/grant revoked/);
		});
	});
});

describe("agy P3-5: PushDevice tokens", () => {
	it("returns the stored lowercase token in created", async () => {
		const r = await jmap("r11-push", [
			[
				"PushDevice/set",
				{
					accountId: "alex",
					create: {
						p: {
							deviceToken: "AB".repeat(32),
							bundleId: "net.alexmiller.courier",
							alertLevel: "all",
						},
					},
				},
				"p",
			],
		]);
		const created = (pick(r, "p").created as Record<string, Args>).p as Args;
		expect(created.deviceToken).toBe("ab".repeat(32));
	});
});

// ---------------------------------------------------------------------------------------------
// Through the Worker: MCP refusals and /jmap/ws.

const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";
let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

async function connect(
	scope: string,
): Promise<{ access: string; grantId: string; clientId: string }> {
	const reg = await fetch("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Round 11",
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
		}),
	});
	const clientId = ((await reg.json()) as { client_id: string }).client_id;
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const q = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "s1",
		code_challenge: b64url(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
		),
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	const page = await fetch(`/authorize?${q}`);
	const text = await page.text();
	const handle = /name="handle" value="([^"]+)"/.exec(text)?.[1] as string;
	const challenge = /data-challenge="([^"]+)"/.exec(text)?.[1] as string;
	const res = await fetch(`/authorize?${q}`, {
		method: "POST",
		headers: {
			cookie: page.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; "),
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			handle,
			assertion: JSON.stringify(await owner.assert(challenge)),
			decision: "approve",
		}),
	});
	const code = new URL(res.headers.get("location") as string).searchParams.get("code") as string;
	const tok = await fetch("/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT,
			client_id: clientId,
			code_verifier: verifier,
			resource: `${ORIGIN}/mcp`,
		}),
	});
	const access = ((await tok.json()) as { access_token: string }).access_token;
	return { access, grantId: access.split(":")[1] as string, clientId };
}

async function tool(token: string, name: string, args: unknown) {
	const res = await fetch("/mcp", {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-06-18",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	const body = await res.text();
	const json = body.startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] as string);
	return (JSON.parse(json) as { result: { isError?: boolean; content: { text: string }[] } })
		.result;
}

describe("agy P2-12: MCP refusals after a clean read", () => {
	it("are audited", async () => {
		const agent = await connect("mail");
		expect((await tool(agent.access, "search_email", { mailbox: "nowhere" })).isError).toBe(true);
		expect((await tool(agent.access, "get_thread", { emailId: "Mnope" })).isError).toBe(true);
		const r = await jmap("alex", [
			[
				"AuditEntry/query",
				{ accountId: "alex", filter: { actor: `agent:${agent.clientId}` } },
				"q",
			],
			[
				"AuditEntry/get",
				{ accountId: "alex", "#ids": { resultOf: "q", name: "AuditEntry/query", path: "/ids" } },
				"g",
			],
		]);
		const errors = (pick(r, "g").list as { tool: string; error: string | null }[])
			.filter((e) => e.error)
			.map((e) => `${e.tool}: ${e.error}`);
		expect(errors.some((e) => /^search_email: .*No mailbox/.test(e))).toBe(true);
		expect(errors.some((e) => /^get_thread: .*Give threadId/.test(e))).toBe(true);
	});
});

describe("agy P3-5: /jmap/ws", () => {
	it("answers a revoked device 401 with a challenge, before the Upgrade check", async () => {
		const device = await connect("jmap");
		await namedStub(env, "alex").revokeGrant(device.grantId);
		const res = await fetch("/jmap/ws", { headers: { authorization: `Bearer ${device.access}` } });
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toContain("Bearer");
		const none = await fetch("/jmap/ws", {
			headers: { authorization: `Bearer ${device.access}`, upgrade: "websocket" },
		});
		expect(none.status).toBe(401);
		expect(none.headers.get("www-authenticate")).toContain("Bearer");
	});
});

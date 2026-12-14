// Review round 8, sending: SMTP relay secrets, Bcc-only sends, hidden destroys, send-as
// revalidation, quota deferrals, the SMTP client, submission validation, MCP keys and tracking.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { checkServerSetting, parseSmtpSecret } from "../src/account/config";
import {
	deferralDelay,
	runSend,
	runSentCopy,
	type SendDeps,
	type SmtpDeps,
} from "../src/account/outbound";
import { dotStuff, type SmtpSocket, smtpSend } from "../src/account/smtp";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { injectPixel, trackingFetch } from "../src/tracking";
import { type Authenticator, addPasskey } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/tracking",
];

async function jmap(object: string, methodCalls: unknown[]): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, { kind: "owner" });
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Record<string, unknown> {
	const hit = r.find(([name, , c]) => c === id && name !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

/** Identity and Drafts of a fresh account object. */
async function setup(object: string) {
	const r = await jmap(object, [
		["Identity/get", { accountId: "alex" }, "i"],
		["Mailbox/get", { accountId: "alex", ids: null }, "m"],
	]);
	const identities = pick(r, "i").list as { id: string; email: string }[];
	const boxes = pick(r, "m").list as { id: string; role: string | null }[];
	return {
		identityId: identities.find((i) => i.email === "alex@household.test")?.id as string,
		drafts: boxes.find((b) => b.role === "drafts")?.id as string,
		sent: boxes.find((b) => b.role === "sent")?.id as string,
	};
}

function draft(
	drafts: string,
	o: { from?: string[]; to?: string[]; bcc?: string[]; html?: boolean } = {},
) {
	return {
		mailboxIds: { [drafts]: true },
		keywords: { $draft: true },
		from: (o.from ?? ["alex@household.test"]).map((email) => ({ name: "Alex", email })),
		to: (o.to ?? ["ann@example.com"]).map((email) => ({ email })),
		...(o.bcc ? { bcc: o.bcc.map((email) => ({ email })) } : {}),
		subject: "Round 8",
		bodyValues: { b: { value: o.html ? "<html><body><p>Hi</p></body></html>" : "Hi" } },
		[o.html ? "htmlBody" : "textBody"]: [
			{ partId: "b", type: o.html ? "text/html" : "text/plain" },
		],
	};
}

/** An Email Service double that records each message. */
function service() {
	const sent: Record<string, unknown>[] = [];
	const email = {
		send: async (m: Record<string, unknown>) => {
			sent.push(m);
			return { messageId: `<cf-${sent.length}@cf>` };
		},
	} as unknown as SendEmail;
	return { sent, email };
}

/** A scripted relay. `silent` lines get no reply at all. */
function relay(opts: { silent?: (line: string) => boolean; onLine?: (l: string) => void } = {}) {
	const hosts: string[] = [];
	let data = new Uint8Array();
	let closed = 0;
	const make = (tls: boolean, greet: boolean): SmtpSocket => {
		let ctl!: ReadableStreamDefaultController<Uint8Array>;
		let done = false;
		const readable = new ReadableStream<Uint8Array>({
			start: (c) => {
				ctl = c;
			},
		});
		const send = (s: string) => {
			if (!done) ctl.enqueue(new TextEncoder().encode(s));
		};
		let inData = false;
		let buf: number[] = [];
		const writable = new WritableStream<Uint8Array>({
			write: async (chunk) => {
				buf.push(...chunk);
				for (;;) {
					if (inData) {
						const s = String.fromCharCode(...buf);
						const end = s.indexOf("\r\n.\r\n");
						if (end < 0) return;
						data = Uint8Array.from(buf.slice(0, end + 2));
						buf = buf.slice(end + 5);
						inData = false;
						send("250 2.0.0 OK\r\n");
						continue;
					}
					const s = String.fromCharCode(...buf);
					const i = s.indexOf("\r\n");
					if (i < 0) return;
					const line = s.slice(0, i);
					buf = buf.slice(i + 2);
					opts.onLine?.(line);
					if (opts.silent?.(line)) continue;
					if (line.startsWith("EHLO"))
						send(tls ? "250-relay\r\n250 AUTH PLAIN\r\n" : "250-relay\r\n250 STARTTLS\r\n");
					else if (line === "STARTTLS") send("220 go\r\n");
					else if (line.startsWith("AUTH")) send("235 ok\r\n");
					else if (line === "DATA") {
						inData = true;
						send("354 go\r\n");
					} else if (line === "QUIT") send("221 bye\r\n");
					else send("250 OK\r\n");
				}
			},
		});
		if (greet) send("220 relay ESMTP\r\n");
		return {
			readable,
			writable,
			close: async () => {
				closed++;
				if (!done) ctl.close();
				done = true;
			},
			startTls: () => make(true, false),
		};
	};
	return {
		connect: (host: string, port: number) => {
			hosts.push(`${host}:${port}`);
			return make(port === 465, true);
		},
		hosts,
		data: () => data,
		closed: () => closed,
	};
}

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

describe("1: SMTP relay secrets", () => {
	const SECRET = JSON.stringify({
		host: "smtp.gmail.com",
		port: 465,
		username: "alex@household.test",
		password: "app-password",
	});

	it("only maps an address to an SMTP_* secret name; the relay comes from the secret", async () => {
		await runInDurableObject(namedStub(env, "r8-smtp-cfg"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(
				checkServerSetting(store, "server.smtpRoutes", { "alex@household.test": "SMTP_A" }),
			).toBeNull();
			// A device can't name a host for a stored password.
			expect(
				checkServerSetting(store, "server.smtpRoutes", {
					"alex@household.test": {
						host: "evil.example",
						port: 465,
						username: "x",
						secret: "SMTP_A",
					},
				}),
			).toMatchObject({ type: "invalidProperties" });
		});
		expect(parseSmtpSecret(SECRET)).toMatchObject({
			route: { host: "smtp.gmail.com", port: 465 },
			password: "app-password",
		});
		for (const bad of [
			"app-password",
			"{}",
			JSON.stringify({ ...JSON.parse(SECRET), port: 25 }),
			JSON.stringify({ ...JSON.parse(SECRET), host: "a b" }),
			JSON.stringify({ ...JSON.parse(SECRET), extra: 1 }),
			JSON.stringify({ ...JSON.parse(SECRET), password: "" }),
		])
			expect(parseSmtpSecret(bad)).toHaveProperty("error");
	});

	it("sends to the secret's host, and fails definitely on a bad secret", async () => {
		const object = "r8-smtp-send";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { a: draft(drafts), b: draft(drafts) } }, "d"],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: { a: { identityId, emailId: "#a" }, b: { identityId, emailId: "#b" } },
				},
				"s",
			],
		]);
		const created = pick(r, "s").created as Record<string, { id: string }>;
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const rel = relay();
			const smtp = (secret: string): SmtpDeps => ({
				connect: rel.connect,
				secret: (n) => (n === "SMTP_A" ? secret : undefined),
				routes: { "alex@household.test": "SMTP_A" },
				ehlo: "mail.test",
			});
			const deps = (secret: string): SendDeps => ({
				store,
				bucket: env.BLOBS,
				email: service().email,
				sendEnabled: true,
				smtp: smtp(secret),
			});
			await runSend(deps(SECRET), created.a?.id as string);
			expect(rel.hosts).toEqual(["smtp.gmail.com:465"]);
			await runSend(deps("just-a-password"), created.b?.id as string);
			expect(rel.hosts).toHaveLength(1);
			expect(
				store.one<{ state: string; error: string }>(
					"SELECT state, error FROM outbox WHERE id = ?",
					created.b?.id ?? "",
				),
			).toMatchObject({ state: "failed", error: expect.stringContaining("SMTP_A") });
		});
	});
});

describe("2: Bcc-only sends", () => {
	it("sends only to the Bcc recipients and doesn't track", async () => {
		const object = "r8-bcc";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					create: { a: draft(drafts, { to: [], bcc: ["hidden@example.com"], html: true }) },
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a", track: true } } },
				"s",
			],
		]);
		const sub = (pick(r, "s").created as Record<string, { id: string; track: boolean }>).a;
		expect(sub).toMatchObject({ track: false, trackingState: "notTracked" });
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(
				store.one<{ track: number }>("SELECT track FROM outbox WHERE id = ?", sub?.id ?? "")?.track,
			).toBe(0);
			const svc = service();
			await runSend(
				{
					store,
					bucket: env.BLOBS,
					email: svc.email,
					sendEnabled: true,
					tracking: { key: "k", host: "t.test" },
				},
				sub?.id as string,
			);
			const m = svc.sent[0] as Record<string, unknown>;
			const dest = [
				...((m.to as unknown[]) ?? []),
				...((m.cc as unknown[]) ?? []),
				...((m.bcc as unknown[]) ?? []),
			];
			expect(dest).toEqual(["hidden@example.com"]);
			expect(m.html).not.toContain("/o/");
		});
	});
});

describe("3: destroying an accepted submission before its Sent copy", () => {
	it("hides the submission and still writes the Sent copy", async () => {
		const object = "r8-hide";
		const { identityId, drafts, sent } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { a: draft(drafts) } }, "d"],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a" } } },
				"s",
			],
		]);
		const id = (pick(r, "s").created as Record<string, { id: string }>).a?.id as string;
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			await runSend({ store, bucket: env.BLOBS, email: service().email, sendEnabled: true }, id);
		});
		const d = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", destroy: [id] }, "x"],
			["EmailSubmission/get", { accountId: "alex", ids: [id] }, "g"],
			["EmailSubmission/query", { accountId: "alex" }, "q"],
		]);
		expect(pick(d, "x").destroyed).toEqual([id]);
		expect(pick(d, "g").notFound).toEqual([id]);
		expect(pick(d, "q").ids).toEqual([]);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			await runSentCopy(
				{ store, bucket: env.BLOBS, email: service().email, sendEnabled: true },
				id,
			);
			expect(store.one("SELECT 1 AS x FROM outbox WHERE id = ?", id)).toBeUndefined();
			const inSent = store.all<{ subject: string }>(
				"SELECT json_extract(e.parsed, '$.subject') AS subject FROM email e JOIN email_mailbox m ON m.email_id = e.id WHERE m.mailbox_id = ?",
				sent,
			);
			expect(inSent.map((e) => e.subject)).toEqual(["Round 8"]);
		});
	});
});

describe("4: send-as removed while queued", () => {
	it("fails before transport and returns the draft", async () => {
		const object = "r8-sendas";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { a: draft(drafts) } }, "d"],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a" } } },
				"s",
			],
		]);
		const id = (pick(r, "s").created as Record<string, { id: string }>).a?.id as string;
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const svc = service();
			await runSend(
				{
					store,
					bucket: env.BLOBS,
					email: svc.email,
					sendEnabled: true,
					allowedSenders: ["alex@second.test"],
				},
				id,
			);
			expect(svc.sent).toHaveLength(0);
			const row = store.one<{ state: string; error: string; email_id: string }>(
				"SELECT state, error, email_id FROM outbox WHERE id = ?",
				id,
			);
			expect(row).toMatchObject({ state: "failed", error: expect.stringContaining("no longer") });
			expect(
				store.one(
					"SELECT 1 AS x FROM email_mailbox WHERE email_id = ? AND mailbox_id = ?",
					row?.email_id ?? "",
					drafts,
				),
			).toBeTruthy();
		});
	});
});

describe("5: daily-limit deferrals", () => {
	it("keeps an ambiguous transport result unknown even if it mentions quota", async () => {
		const object = "r8-ambiguous";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { a: draft(drafts) } }, "d"],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a" } } },
				"s",
			],
		]);
		const id = (pick(r, "s").created as Record<string, { id: string }>).a?.id as string;
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			let calls = 0;
			const email = {
				send: async () => {
					calls++;
					throw new Error("invalid response after delivery: daily quota");
				},
			} as unknown as SendEmail;
			const deps = { store, bucket: env.BLOBS, email, sendEnabled: true };
			await runSend(deps, id);
			await runSend(deps, id);
			expect(calls).toBe(1);
			expect(store.one("SELECT state FROM outbox WHERE id = ?", id)).toMatchObject({
				state: "unknown",
			});
		});
	});
	it("retries at quota windows, not job backoff", async () => {
		expect(deferralDelay(1)).toBe(3_600_000);
		expect(deferralDelay(2)).toBe(7_200_000);
		expect(deferralDelay(10)).toBe(86_400_000);
		const object = "r8-daily";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { a: draft(drafts) } }, "d"],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a" } } },
				"s",
			],
		]);
		const id = (pick(r, "s").created as Record<string, { id: string }>).a?.id as string;
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const email = {
				send: async () => {
					throw new Error("daily sending quota exceeded");
				},
			} as unknown as SendEmail;
			const deps = { store, bucket: env.BLOBS, email, sendEnabled: true };
			const t0 = Date.now();
			const first = (await runSend(deps, id)) as number;
			expect(first - t0).toBeGreaterThanOrEqual(3_600_000);
			expect(first - t0).toBeLessThan(3_700_000);
			const second = (await runSend(deps, id)) as number;
			expect(second - Date.now()).toBeGreaterThan(7_100_000);
		});
	});
});

describe("6: SMTP client", () => {
	it("keeps 8-bit bytes, normalizes bare LF and stuffs leading dots", () => {
		const input = Uint8Array.from([0x41, 0x80, 0x9f, 0x0a, 0x2e, 0x42, 0x0d, 0x0a, 0xff]);
		expect([...dotStuff(input)]).toEqual([
			0x41, 0x80, 0x9f, 0x0d, 0x0a, 0x2e, 0x2e, 0x42, 0x0d, 0x0a, 0xff, 0x0d, 0x0a, 0x2e, 0x0d,
			0x0a,
		]);
	});

	it("sends AUTH PLAIN as base64 of UTF-8", async () => {
		let auth = "";
		const rel = relay({
			onLine: (l) => {
				if (l.startsWith("AUTH")) auth = l;
			},
		});
		await smtpSend(
			rel.connect,
			{ host: "smtp.test", port: 587, username: "zoë@example.com", password: "" } as never,
			"pässwörd✓",
			"a@example.com",
			["b@example.com"],
			new TextEncoder().encode("Subject: x\r\n\r\nhi\r\n"),
			"m",
		);
		const b = Uint8Array.from(atob(auth.slice("AUTH PLAIN ".length)), (c) => c.charCodeAt(0));
		expect(new TextDecoder().decode(b)).toBe("\0zoë@example.com\0pässwörd✓");
	});

	it("applies one deadline to writes and closes the socket", async () => {
		let closed = false;
		const stuck: SmtpSocket = {
			readable: new ReadableStream({
				start: (c) => c.enqueue(new TextEncoder().encode("220 hi\r\n")),
			}),
			// Every write hangs.
			writable: new WritableStream({ write: () => new Promise(() => undefined) }),
			close: async () => {
				closed = true;
			},
			startTls: () => stuck,
		};
		const t0 = Date.now();
		await expect(
			smtpSend(
				() => stuck,
				{ host: "smtp.test", port: 465, username: "u" },
				"p",
				"a@example.com",
				["b@example.com"],
				new Uint8Array(),
				"m",
				200,
			),
		).rejects.toMatchObject({ definite: true, message: expect.stringContaining("timed out") });
		expect(Date.now() - t0).toBeLessThan(2_000);
		expect(closed).toBe(true);
	});

	it("keeps a final 250 when QUIT stalls", async () => {
		const rel = relay({ silent: (l) => l === "QUIT" });
		await expect(
			smtpSend(
				rel.connect,
				{ host: "smtp.test", port: 465, username: "u" },
				"p",
				"a@example.com",
				["b@example.com"],
				new TextEncoder().encode("Subject: x\r\n\r\nhi\r\n"),
				"m",
				300,
			),
		).resolves.toBeUndefined();
		expect(rel.closed()).toBeGreaterThan(0);
	});
});

describe("7: EmailSubmission/set validation", () => {
	it("refuses bad From, envelopes and FUTURERELEASE parameters", async () => {
		const object = "r8-validate";
		const { identityId, drafts } = await setup(object);
		const env1 = (mailFrom: unknown, rcptTo: unknown = [{ email: "ann@example.com" }]) => ({
			identityId,
			emailId: "#one",
			envelope: { mailFrom, rcptTo },
		});
		const hold = (parameters: Record<string, string>) =>
			env1({ email: "alex@household.test", parameters });
		const r = await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					create: {
						one: draft(drafts),
						two: draft(drafts, { from: ["alex@household.test", "alex@second.test"] }),
					},
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						twoFrom: { identityId, emailId: "#two" },
						otherSender: env1({ email: "alex@second.test" }),
						stringFrom: env1("alex@household.test"),
						noEmail: env1({}),
						rcptObj: env1({ email: "alex@household.test" }, { email: "ann@example.com" }),
						rcptNum: env1({ email: "alex@household.test" }, [{ email: 5 }]),
						both: hold({ HOLDFOR: "60", HOLDUNTIL: "2099-01-01T00:00:00Z" }),
						emptyFor: hold({ HOLDFOR: "" }),
						ok: hold({ HOLDFOR: "60" }),
					},
				},
				"s",
			],
		]);
		const s = pick(r, "s");
		const nc = s.notCreated as Record<string, { type: string }>;
		expect(nc.twoFrom?.type).toBe("invalidEmail");
		expect(nc.otherSender?.type).toBe("forbiddenMailFrom");
		for (const k of ["stringFrom", "noEmail", "rcptObj", "rcptNum", "both", "emptyFor"])
			expect(nc[k], k).toMatchObject({ type: "invalidProperties", properties: ["envelope"] });
		expect(Object.keys(s.created as object)).toEqual(["ok"]);
	});
});

// MCP harness (as in mcp.test.ts).
const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";
const web = (path: string, init?: RequestInit) =>
	exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

async function agentToken(): Promise<string> {
	const reg = await web("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Test Agent",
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
		scope: "mail",
		state: "s1",
		code_challenge: b64url(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
		),
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	const page = await web(`/authorize?${q}`);
	const text = await page.text();
	const handle = /name="handle" value="([^"]+)"/.exec(text)?.[1] as string;
	const pk = /data-challenge="([^"]+)"/.exec(text)?.[1] as string;
	const cookie = page.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	const res = await web(`/authorize?${q}`, {
		method: "POST",
		headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			handle,
			assertion: JSON.stringify(await owner.assert(pk)),
			decision: "approve",
		}),
	});
	const code = new URL(res.headers.get("location") as string).searchParams.get("code") as string;
	const tok = await web("/oauth/token", {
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
	return ((await tok.json()) as { access_token: string }).access_token;
}

async function tool(token: string, name: string, args: unknown): Promise<Record<string, unknown>> {
	const res = await web("/mcp", {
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
	const r = (JSON.parse(json) as { result: { isError?: boolean; content: { text: string }[] } })
		.result;
	const text = r.content[0]?.text as string;
	if (r.isError) throw new Error(text);
	return JSON.parse(text.startsWith("{") ? text : text.slice(text.indexOf("\n\n") + 2));
}

describe("8: MCP send_email keys", () => {
	it("accepts a 100-character key and repeats without a second draft", async () => {
		const token = await agentToken();
		const args = {
			to: [{ email: "bob@example.com" }],
			subject: "Long key",
			text: "Hi",
			sendAt: new Date(Date.now() + 3_600_000).toISOString(),
			idempotencyKey: "k".repeat(100),
		};
		const first = await tool(token, "send_email", args);
		expect(first.submission).toBeTruthy();
		const drafts = async () =>
			((await tool(token, "search_email", { mailbox: "drafts" })) as { emails: unknown[] }).emails
				.length;
		const before = await drafts();
		const again = await tool(token, "send_email", args);
		expect(again.repeated).toBe(true);
		expect(await drafts()).toBe(before);
		const keys = await runInDurableObject(namedStub(env, "alex"), async (_i, state) =>
			state.storage.sql
				.exec<{ key: string }>("SELECT key FROM idempotency WHERE key LIKE 'mcp:%'")
				.toArray()
				.map((r) => r.key),
		);
		expect(keys.length).toBeGreaterThan(0);
		for (const k of keys) expect(k.length).toBeLessThanOrEqual(128);
	});
});

describe("9: open tracking", () => {
	it("doesn't put the image inside an attribute value", () => {
		const html = '<html><body><div data-x="</body>">Hi</div></body></html>';
		expect(injectPixel(html, "u")).toBe(
			`<html><body><div data-x="</body>">Hi</div>${injectPixel("", "u")}</body></html>`,
		);
	});

	it("writes the cooldown entry before recording", async () => {
		const token = "c".repeat(22);
		const { pixelUrl, trackingHost } = await import("../src/tracking");
		const url = await pixelUrl(trackingHost(env), env.TRACKING_HMAC_KEY as string, token);
		const waits: Promise<unknown>[] = [];
		const ctx = {
			waitUntil: (p: Promise<unknown>) => waits.push(p),
		} as unknown as ExecutionContext;
		let cachedAtRecord: boolean | null = null;
		await trackingFetch(new Request(url), env, ctx, async () => {
			cachedAtRecord = !!(await caches.default.match(
				new Request(`https://${trackingHost(env)}/cooldown/${token}`),
			));
		});
		await Promise.all(waits);
		expect(cachedAtRecord).toBe(true);
	});

	it("pushes TrackingEvent with the EmailSubmission when the state changes", async () => {
		const object = "r8-track-push";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { a: draft(drafts, { html: true }) } }, "d"],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a", track: true } } },
				"s",
			],
		]);
		const id = (pick(r, "s").created as Record<string, { id: string }>).a?.id as string;
		await runInDurableObject(namedStub(env, object), async (instance, state) => {
			const token = state.storage.sql
				.exec<{ t: string }>("SELECT tracking_token AS t FROM outbox WHERE id = ?", id)
				.one().t;
			state.storage.sql.exec(
				"UPDATE outbox SET released_at = ? WHERE id = ?",
				Date.now() - 3_600_000,
				id,
			);
			const pushed: string[][] = [];
			const obj = instance as unknown as {
				store: Store;
				broadcast: () => void;
				recordOpen: (t: string, ua: string, asn: number | null) => Promise<boolean>;
			};
			obj.broadcast = () => pushed.push(obj.store.takeTouched().sort());
			expect(await obj.recordOpen(token, "Mozilla/5.0 Thunderbird", 7922)).toBe(true);
			expect(pushed).toEqual([["EmailSubmission", "TrackingEvent"]]);
			expect(await obj.recordOpen(token, "Mozilla/5.0 Thunderbird", 7922)).toBe(false);
			expect(pushed).toHaveLength(1);
			expect(obj.store.takeTouched()).not.toContain("TrackingEvent");
		});
	});
});

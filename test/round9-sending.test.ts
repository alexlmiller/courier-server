// Review round 9, sending: SMTP framing, Sent copies, release revalidation, FUTURERELEASE,
// deferrals, tracking dedupe, MCP send_email, APNs provider tokens and legacy device tokens.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { runSend, runSentCopy, type SendDeps } from "../src/account/outbound";
import { dotStuff } from "../src/account/smtp";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { normalizeDeviceTokens } from "../src/jmap/devices";
import { releaseTime, validEnvelope } from "../src/jmap/submission";
import { base64Size } from "../src/mcp/tools";
import { forgetProviderToken, providerToken } from "../src/push/apns";
import { type Authenticator, addPasskey } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/tracking",
	"https://alexmiller.net/jmap/settings",
	"https://alexmiller.net/jmap/apns",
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

function draft(drafts: string, o: { to?: string[]; html?: boolean } = {}) {
	return {
		mailboxIds: { [drafts]: true },
		keywords: { $draft: true },
		from: [{ name: "Alex", email: "alex@household.test" }],
		to: (o.to ?? ["ann@example.com"]).map((email) => ({ email })),
		subject: "Round 9",
		bodyValues: { b: { value: o.html ? "<html><body><p>Hi</p></body></html>" : "Hi" } },
		[o.html ? "htmlBody" : "textBody"]: [
			{ partId: "b", type: o.html ? "text/html" : "text/plain" },
		],
	};
}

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

/** Creates one submission; returns its id. */
async function submit(
	object: string,
	extra: Record<string, unknown> = {},
	o: { html?: boolean } = {},
): Promise<string> {
	const { identityId, drafts } = await setup(object);
	const r = await jmap(object, [
		["Email/set", { accountId: "alex", create: { a: draft(drafts, o) } }, "d"],
		[
			"EmailSubmission/set",
			{ accountId: "alex", create: { a: { identityId, emailId: "#a", ...extra } } },
			"s",
		],
	]);
	const id = (pick(r, "s").created as Record<string, { id: string }> | null)?.a?.id;
	if (!id) throw new Error(JSON.stringify(r));
	return id;
}

const deps = (store: Store, email = service().email): SendDeps => ({
	store,
	bucket: env.BLOBS,
	email,
	sendEnabled: true,
});

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

describe("P1-10: dot-stuffing", () => {
	/** The previous implementation, as the reference (with round 10's bare CR as a line end). */
	function reference(mime: Uint8Array): number[] {
		const out: number[] = [];
		let lineStart = true;
		for (let i = 0; i < mime.length; i++) {
			const b = mime[i] as number;
			if (lineStart && b === 0x2e) out.push(0x2e);
			if (b === 0x0a) {
				if (mime[i - 1] !== 0x0d) out.push(0x0d);
				out.push(0x0a);
				lineStart = true;
				continue;
			}
			if (b === 0x0d && mime[i + 1] !== 0x0a) {
				out.push(0x0d, 0x0a);
				lineStart = true;
				continue;
			}
			out.push(b);
			lineStart = false;
		}
		if (!lineStart) out.push(0x0d, 0x0a);
		out.push(0x2e, 0x0d, 0x0a);
		return out;
	}

	it("matches the byte-by-byte rules and fills an exactly sized array", () => {
		const alphabet = [0x2e, 0x0a, 0x0d, 0x41, 0xff];
		for (let n = 0; n < 300; n++) {
			const input = Uint8Array.from(
				{ length: n % 40 },
				(_, i) => alphabet[(i * 7 + n * 13) % alphabet.length] as number,
			);
			const out = dotStuff(input);
			expect([...out]).toEqual(reference(input));
			expect(out.buffer.byteLength).toBe(out.length);
		}
		const big = new Uint8Array(3_000_000).fill(0x2e);
		for (let i = 1; i < big.length; i += 2) big[i] = 0x0a;
		expect(dotStuff(big).length).toBe(reference(big).length);
	});
});

describe("agy P1-2 and P2-6: Sent copies", () => {
	it("two overlapping runs write one Sent copy for a hidden submission", async () => {
		const object = "r9-sentcopy-race";
		const id = await submit(object);
		const { sent } = await setup(object);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			await runSend(deps(new Store(state.storage, "alex")), id);
		});
		await jmap(object, [["EmailSubmission/set", { accountId: "alex", destroy: [id] }, "x"]]);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			await Promise.all([runSentCopy(deps(store), id), runSentCopy(deps(store), id)]);
			expect(store.one("SELECT 1 AS x FROM outbox WHERE id = ?", id)).toBeUndefined();
			const inSent = store.all("SELECT email_id FROM email_mailbox WHERE mailbox_id = ?", sent);
			expect(inSent).toHaveLength(1);
		});
	});

	it("a missing snapshot fails the job and keeps the row; GC keeps a hidden one while its job is dead", async () => {
		const object = "r9-sentcopy-missing";
		const id = await submit(object);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			await runSend(deps(new Store(state.storage, "alex")), id);
		});
		await jmap(object, [["EmailSubmission/set", { accountId: "alex", destroy: [id] }, "x"]]);
		await runInDurableObject(namedStub(env, object), async (instance, state) => {
			const store = new Store(state.storage, "alex");
			store.run("UPDATE outbox SET blob_id = 'Gmissing' WHERE id = ?", id);
			await expect(runSentCopy(deps(store), id)).rejects.toThrow(/missing/);
			expect(store.one("SELECT hidden FROM outbox WHERE id = ?", id)).toEqual({ hidden: 1 });
			// The job is still pending: GC keeps the row.
			await (instance as AccountDO).gc();
			expect(store.one("SELECT 1 AS x FROM outbox WHERE id = ?", id)).toBeTruthy();
			store.run(
				"UPDATE job SET state = 'dead' WHERE kind = 'sentcopy' AND json_extract(payload, '$.submissionId') = ?",
				id,
			);
			// Codex P1-9 (round 10): a dead job keeps the row until the operator retries or discards.
			await (instance as AccountDO).gc();
			expect(store.one("SELECT 1 AS x FROM outbox WHERE id = ?", id)).toBeTruthy();
		});
	});
});

describe("Codex P2 outbound.ts:251: release revalidation", () => {
	it("fails a queued submission whose envelope sender is not its From", async () => {
		const object = "r9-legacy-envelope";
		const id = await submit(object, {
			envelope: {
				mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "600" } },
				rcptTo: [{ email: "ann@example.com", parameters: null }],
			},
		});
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			// As an older release could have queued it.
			store.run(
				"UPDATE outbox SET envelope = ? WHERE id = ?",
				JSON.stringify({
					mailFrom: { email: "alex@second.test", parameters: null },
					rcptTo: [{ email: "ann@example.com", parameters: null }],
				}),
				id,
			);
			const svc = service();
			await runSend(
				{
					...deps(store, svc.email),
					allowedSenders: ["alex@household.test", "alex@second.test"],
				},
				id,
			);
			expect(svc.sent).toHaveLength(0);
			expect(store.one("SELECT state, error FROM outbox WHERE id = ?", id)).toMatchObject({
				state: "failed",
				error: expect.stringContaining("forbiddenMailFrom"),
			});
		});
	});
});

describe("agy P2-8: daily-limit deferral", () => {
	it("a local failure that mentions 'daily' fails instead of deferring", async () => {
		const object = "r9-daily-local";
		const id = await submit(object);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const out = await runSend(
				{
					...deps(store),
					smtp: {
						connect: () => {
							throw new Error("no connection expected");
						},
						secret: () => undefined,
						routes: { "alex@household.test": "SMTP_DAILY" },
						ehlo: "mail.test",
					},
				},
				id,
			);
			expect(out).toBe(true);
			expect(store.one<{ state: string }>("SELECT state FROM outbox WHERE id = ?", id)?.state).toBe(
				"failed",
			);
		});
	});
});

describe("agy P1-7: idempotent repeat with tracking", () => {
	it("returns track and trackingState", async () => {
		const object = "r9-repeat-track";
		const { identityId, drafts } = await setup(object);
		const create = (cid: string) => [
			["Email/set", { accountId: "alex", create: { [cid]: draft(drafts, { html: true }) } }, "d"],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: { a: { identityId, emailId: `#${cid}`, idempotencyKey: "r9-k", track: true } },
				},
				"s",
			],
		];
		const first = (pick(await jmap(object, create("x")), "s").created as Record<string, unknown>).a;
		const again = (pick(await jmap(object, create("y")), "s").created as Record<string, unknown>).a;
		expect(first).toMatchObject({ track: true, trackingState: "noSignal" });
		expect(again).toMatchObject({ track: true, trackingState: "noSignal" });
	});
});

describe("agy P3-2: same-request duplicate key", () => {
	it("still runs onSuccess for the create that won the key", async () => {
		const object = "r9-dup-key";
		const { identityId, drafts } = await setup(object);
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { m: draft(drafts) } }, "d"],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						a: { identityId, emailId: "#m", idempotencyKey: "dup" },
						b: { identityId, emailId: "#m", idempotencyKey: "dup" },
					},
					onSuccessDestroyEmail: ["#a", "#b"],
				},
				"s",
			],
		]);
		const created = pick(r, "s").created as Record<string, { id: string }>;
		expect(created.a?.id).toBe(created.b?.id);
		const emailId = (pick(r, "d").created as Record<string, { id: string }>).m?.id as string;
		const implicit = r.filter(([n]) => n === "Email/set")[1]?.[1] as Record<string, unknown>;
		expect(implicit.destroyed).toEqual([emailId]);
		expect(implicit.notDestroyed).toEqual({});
	});
});

describe("agy P2-7 and P3-2: envelope validation", () => {
	const env1 = (parameters: Record<string, string | null> | null) => ({
		mailFrom: { email: "alex@household.test", parameters },
		rcptTo: [{ email: "ann@example.com", parameters: null }],
	});

	it("reads FUTURERELEASE names in any case and refuses nulls and duplicates", () => {
		const now = 1_000_000;
		expect(releaseTime(env1({ HoldFor: "60" }), now)).toBe(now + 60_000);
		expect(releaseTime(env1({ holduntil: new Date(now + 5000).toISOString() }), now)).toBe(
			now + 5000,
		);
		for (const bad of [
			{ HOLDFOR: null },
			{ HOLDFOR: "60", HoldFor: "60" },
			{ holdFor: "60", HOLDUNTIL: "2099-01-01T00:00:00Z" },
		])
			expect(releaseTime(env1(bad), now), JSON.stringify(bad)).toMatchObject({
				type: "invalidProperties",
			});
		expect(releaseTime(env1({ SIZE: "100" }), now)).toBe(now);
	});

	it("validates and dedupes rcptTo", () => {
		const v = validEnvelope({
			mailFrom: { email: "alex@household.test" },
			rcptTo: [
				{ email: "Ann@example.com", parameters: null },
				{ email: "ann@EXAMPLE.com", parameters: null },
				{ email: "bob@example.com", parameters: null },
			],
		});
		expect(v?.rcptTo.map((r) => r.email)).toEqual(["Ann@example.com", "bob@example.com"]);
		for (const email of ["no-at", "a b@example.com", "<a@example.com>", "a@b@c", "a@\r\nx"])
			expect(
				validEnvelope({ mailFrom: { email: "alex@household.test" }, rcptTo: [{ email }] }),
				email,
			).toBeNull();
	});
});

/** A tracked, accepted submission released an hour ago; returns its token. */
async function trackedSend(object: string): Promise<{ id: string; token: string }> {
	const id = await submit(object, { track: true }, { html: true });
	return runInDurableObject(namedStub(env, object), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		await runSend(
			{ ...deps(store), tracking: { key: env.TRACKING_HMAC_KEY as string, host: "t.test" } },
			id,
		);
		store.run("UPDATE outbox SET released_at = ? WHERE id = ?", Date.now() - 3_600_000, id);
		const token = store.one<{ t: string }>(
			"SELECT tracking_token AS t FROM outbox WHERE id = ?",
			id,
		)?.t as string;
		return { id, token };
	});
}

describe("Codex P2 tracking.ts:168 and agy P2-9: recording opens", () => {
	it("stores one event for simultaneous hits that change nothing", async () => {
		const object = "r9-pixel-dedupe";
		const { token } = await trackedSend(object);
		const stub = namedStub(env, object);
		expect(await stub.recordOpen(token, "Mozilla/5.0", 714)).toBe(true);
		await Promise.all([
			stub.recordOpen(token, "Mozilla/5.0", 714),
			stub.recordOpen(token, "Mozilla/5.0", 714),
		]);
		// A state change inside the cooldown is still recorded.
		expect(await stub.recordOpen(token, "Mozilla/5.0 Thunderbird", 7922)).toBe(true);
		await runInDurableObject(stub, async (_i, state) => {
			const sources = state.storage.sql
				.exec<{ s: string }>(
					"SELECT json_extract(data, '$.source') AS s FROM x_object WHERE type = 'TrackingEvent' ORDER BY created",
				)
				.toArray()
				.map((r) => r.s);
			expect(sources).toEqual(["apple-privacy", "client"]);
		});
	});

	it("keeps a TrackingEvent change that was pending before the call", async () => {
		const object = "r9-untouch";
		await runInDurableObject(namedStub(env, object), async (instance) => {
			const store = (instance as unknown as { store: Store }).store;
			store.takeTouched();
			store.tx(() => store.change("TrackingEvent", "vgc", "d"));
			expect(await (instance as AccountDO).recordOpen("z".repeat(22), "x", null)).toBe(false);
			expect(store.touches("TrackingEvent")).toBe(true);
		});
	});
});

describe("agy P2-23: APNs provider token", () => {
	it("a late rejection of an older token keeps the newer one", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
		])) as CryptoKeyPair;
		const pkcs8 = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = { key: btoa(String.fromCharCode(...pkcs8)), keyId: "K", teamId: "T" };
		forgetProviderToken();
		const old = await providerToken(cfg);
		forgetProviderToken(old);
		const fresh = await providerToken(cfg);
		expect(fresh).not.toBe(old);
		forgetProviderToken(old);
		expect(await providerToken(cfg)).toBe(fresh);
		forgetProviderToken(fresh);
		expect(await providerToken(cfg)).not.toBe(fresh);
	});
});

describe("Codex P3: legacy uppercase device tokens", () => {
	it("are matched in any case on create and normalized before an alert", async () => {
		const object = "r9-devices";
		const upper = "AB".repeat(32);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const row = (id: string, token: string, created: number) =>
				store.run(
					"INSERT INTO x_object (type, id, data, created, updated) VALUES ('PushDevice', ?, ?, ?, ?)",
					id,
					JSON.stringify({
						deviceToken: token,
						bundleId: "net.alexmiller.courier",
						environment: "production",
						alertLevel: "important",
						grantId: null,
					}),
					created,
					created,
				);
			row("dold", upper, 1);
			row("ddup", upper.toLowerCase().replace(/^ab/, "AB"), 2);
		});
		const r = await jmap(object, [
			[
				"PushDevice/set",
				{
					accountId: "alex",
					create: {
						p: { deviceToken: upper.toLowerCase(), bundleId: "net.alexmiller.courier" },
					},
				},
				"p",
			],
		]);
		expect((pick(r, "p").notCreated as Record<string, unknown>).p).toMatchObject({
			type: "alreadyExists",
		});
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			normalizeDeviceTokens(store);
			const rows = store.all<{ id: string; t: string }>(
				"SELECT id, json_extract(data, '$.deviceToken') AS t FROM x_object WHERE type = 'PushDevice'",
			);
			expect(rows).toEqual([{ id: "dold", t: upper.toLowerCase() }]);
			expect(
				store.one("SELECT 1 AS x FROM tombstone WHERE type = 'PushDevice' AND id = 'ddup'"),
			).toBeTruthy();
		});
	});
});

// MCP harness (as in round8-sending.test.ts).
const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";
const web = (path: string, init?: RequestInit) =>
	exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

async function agent(): Promise<{ token: string; clientId: string }> {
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
	return { token: ((await tok.json()) as { access_token: string }).access_token, clientId };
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

const ledger = () =>
	runInDurableObject(namedStub(env, "alex"), async (_i, state) =>
		state.storage.sql
			.exec<{ key: string; submission_id: string }>("SELECT key, submission_id FROM idempotency")
			.toArray(),
	);

describe("MCP send_email", () => {
	it("Codex P1-7: finds a derived key in the format from before client ids were hashed", async () => {
		const { token, clientId } = await agent();
		const day = Math.floor(Date.now() / 86_400_000);
		for (const [n, keyDay] of [
			[1, day],
			[2, day - 1],
		] as const) {
			const args = {
				to: [{ email: "bob@example.com" }],
				subject: `Legacy ${n}`,
				text: "Hi",
				sendAt: new Date(Date.now() + 3_600_000).toISOString(),
			};
			const before = new Set((await ledger()).map((r) => r.key));
			const first = await tool(token, "send_email", args);
			expect(first.submission).toBeTruthy();
			const added = (await ledger()).find((r) => !before.has(r.key));
			const digest = /:h:([0-9a-f]+):\d+$/.exec(added?.key ?? "")?.[1] as string;
			// Rewrite it as the earlier release recorded it.
			await runInDurableObject(namedStub(env, "alex"), async (_i, state) => {
				state.storage.sql.exec(
					"UPDATE idempotency SET key = ? WHERE key = ?",
					`mcp:${clientId}:h:${digest}:${keyDay}`,
					added?.key as string,
				);
			});
			const again = await tool(token, "send_email", args);
			expect(again.repeated, `day offset ${day - keyDay}`).toBe(true);
			expect((again.submission as { id: string }).id).toBe(added?.submission_id);
		}
	});

	it("Codex P2: a send refused through notCreated is audited as a failure", async () => {
		const { token } = await agent();
		const to = Array.from({ length: 51 }, (_, i) => ({ email: `r${i}@example.com` }));
		await expect(
			tool(token, "send_email", { to, subject: "Too many", text: "Hi" }),
		).rejects.toThrow(/tooManyRecipients/);
		const audit = await runInDurableObject(namedStub(env, "alex"), async (_i, state) =>
			state.storage.sql
				.exec<{ methods: string; error: string | null }>(
					"SELECT methods, error FROM x_audit WHERE tool = 'send_email' ORDER BY at DESC, rowid DESC LIMIT 1",
				)
				.one(),
		);
		expect(audit.methods).toContain("EmailSubmission/set");
		expect(audit.error).toMatch(/notCreated send: tooManyRecipients/);
	});

	it("Codex P2: sizes inline attachments from their encoding, and the transport caps the body", async () => {
		expect(base64Size("")).toBe(0);
		expect(base64Size("QQ==")).toBe(1);
		expect(base64Size("QUI=")).toBe(2);
		expect(base64Size("QUJD")).toBe(3);
		expect(base64Size("!".repeat(40_000_000))).toBe(30_000_000);
		// A body over the MCP transport's 4 MiB default never reaches the tool.
		const { token } = await agent();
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
				params: {
					name: "send_email",
					arguments: {
						to: [{ email: "bob@example.com" }],
						subject: "Big",
						text: "Hi",
						attachments: [
							{
								name: "a.bin",
								type: "application/octet-stream",
								contentBase64: "A".repeat(5_000_000),
							},
						],
					},
				},
			}),
		});
		expect(res.status).toBe(413);
		await res.body?.cancel();
	});

	it("agy P3-2: the default From is the first server.sendAs address", async () => {
		const { token } = await agent();
		const s = await jmap("alex", [
			[
				"Setting/set",
				{
					accountId: "alex",
					create: {
						s: { key: "server.sendAs", value: ["alex@second.test", "alex@household.test"] },
					},
				},
				"s",
			],
		]);
		expect(Object.keys(pick(s, "s").created as object)).toEqual(["s"]);
		const out = await tool(token, "send_email", {
			to: [{ email: "bob@example.com" }],
			subject: "Default from",
			text: "Hi",
			draftOnly: true,
		});
		const id = (out.draft as { id: string }).id;
		const g = await jmap("alex", [
			["Email/get", { accountId: "alex", ids: [id], properties: ["from"] }, "g"],
		]);
		expect((pick(g, "g").list as { from: { email: string }[] }[])[0]?.from[0]?.email).toBe(
			"alex@second.test",
		);
	});
});

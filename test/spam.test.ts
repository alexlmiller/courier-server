import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { extractSpamTokens } from "../src/account/spam-bayes";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { acceptMessage } from "../src/ingest/accept";
import { expireJunk, ingestVerdict, spamScore } from "../src/jmap/spam";
import { parseEmail } from "../src/mailcore";
import { subjectTokens } from "../src/triage/model";
import { type Authenticator, addPasskey } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
type Email = {
	id: string;
	mailboxIds: Record<string, boolean>;
	keywords: Record<string, boolean>;
	junkReason: string | null;
	triage: unknown;
};
const OBJECT = "alex";
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"https://alexmiller.net/jmap/triage",
	"https://alexmiller.net/jmap/settings",
	"https://alexmiller.net/jmap/spam",
];

function mime(headers: string[], body = "Hello."): Uint8Array {
	return new TextEncoder().encode(
		`${[...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n")}\r\n`,
	);
}

const pass = (domain: string) =>
	`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=${domain}`;
const domainOf = (a: string) => a.slice(a.indexOf("@") + 1);

let seq = 0;
/** Ingests a message. `auth` replaces the passing Authentication-Results field ("" drops it). */
async function deliver(from: string, o: { name?: string; auth?: string } = {}): Promise<string> {
	const auth = o.auth ?? pass(domainOf(from));
	const bytes = mime([
		...(auth ? [auth] : []),
		`From: ${o.name ? `"${o.name}" ` : ""}<${from}>`,
		"To: alex@household.test",
		`Subject: Message ${++seq}`,
		`Message-ID: <m${seq}.${Date.now()}@test>`,
		"Date: Sat, 05 Dec 2026 10:00:00 +0000",
	]);
	const rec = await acceptMessage(env, bytes, {
		mailFrom: from,
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	return (await namedStub(env, OBJECT).ingest(rec.receiptId, parseEmail(bytes))).emailId as string;
}

async function jmap(methodCalls: unknown[]): Promise<Responses> {
	const r = await namedStub(env, OBJECT).jmap({ using: USING, methodCalls }, { kind: "owner" });
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

async function first(methodCalls: unknown[]): Promise<Record<string, unknown>> {
	return (await jmap(methodCalls))[0]?.[1] as Record<string, unknown>;
}

async function boxes(): Promise<Record<string, string>> {
	const r = await first([["Mailbox/get", { accountId: "alex", ids: null }, "m"]]);
	return Object.fromEntries(
		(r.list as { id: string; role: string | null }[])
			.filter((m) => m.role)
			.map((m) => [m.role, m.id]),
	);
}

async function email(id: string): Promise<Email> {
	const r = await first([
		[
			"Email/get",
			{
				accountId: "alex",
				ids: [id],
				properties: ["mailboxIds", "keywords", "junkReason", "triage"],
			},
			"g",
		],
	]);
	return (r.list as Email[])[0] as Email;
}

async function update(id: string, patch: Record<string, unknown>) {
	const r = await first([["Email/set", { accountId: "alex", update: { [id]: patch } }, "s"]]);
	expect(r.notUpdated).toEqual({});
}

async function rules(sender: string): Promise<Record<string, unknown>[]> {
	const r = await jmap([
		["SpamRule/query", { accountId: "alex", filter: { sender } }, "q"],
		[
			"SpamRule/get",
			{ accountId: "alex", "#ids": { resultOf: "q", name: "SpamRule/query", path: "/ids" } },
			"g",
		],
	]);
	return r[1]?.[1].list as Record<string, unknown>[];
}

async function setRule(create: Record<string, unknown>) {
	return first([["SpamRule/set", { accountId: "alex", create: { r: create } }, "s"]]);
}

async function corrections(emailId: string) {
	return runInDurableObject(namedStub(env, OBJECT), (_i, state) =>
		new Store(state.storage, "alex").all(
			"SELECT verdict, sender, actor FROM spam_correction WHERE email_id = ? ORDER BY id",
			emailId,
		),
	);
}

async function addContact(address: string) {
	await runInDurableObject(namedStub(env, OBJECT), (_i, state) => {
		new Store(state.storage, "alex").run(
			"INSERT OR IGNORE INTO correspondent (address, first_at, last_at) VALUES (?, 1, 1)",
			address,
		);
	});
}

describe("hybrid delivery", () => {
	it("files corroborated warnings from day one, honors rescue and supports immediate rollback", async () => {
		const b = await boxes();
		const receive = async (from: string) => {
			const bytes = mime(
				[
					pass(domainOf(from)),
					`From: <${from}>`,
					"To: alex@household.test",
					"Reply-To: <elsewhere@gmail.com>",
					"Subject: URGENT PAYMENT ALERT",
					`Message-ID: <warning${++seq}@test>`,
				],
				"Confirm your account immediately",
			);
			expect(spamScore(parseEmail(bytes)).score).toBe(2);
			const rec = await acceptMessage(env, bytes, {
				mailFrom: from,
				rcptTo: "alex@household.test",
				source: "test",
				authResults: null,
				forwardTo: null,
			});
			const { emailId } = await namedStub(env, OBJECT).ingest(rec.receiptId, parseEmail(bytes));
			return email(emailId as string);
		};
		const sender = "pat@first.example";
		const firstMail = await receive(sender);
		expect(firstMail).toMatchObject({
			mailboxIds: { [b.junk as string]: true },
			keywords: { $junk: true },
			junkReason: "hybrid: starter and spam rules",
			triage: null,
		});
		expect(await corrections(firstMail.id)).toEqual([]);
		await update(firstMail.id, { mailboxIds: { [b.inbox as string]: true } });
		expect((await email(firstMail.id)).keywords.$notjunk).toBe(true);
		expect((await receive(sender)).mailboxIds).toEqual({ [b.inbox as string]: true });
		const contact = "chris@friend.example";
		await addContact(contact);
		expect((await receive(contact)).mailboxIds).toEqual({ [b.inbox as string]: true });
		const held = await receive("devon@second.example");
		expect(held.keywords.$junk).toBe(true);
		const r = await first([
			[
				"Setting/set",
				{ accountId: "alex", create: { s: { key: "server.hybridSpam", value: false } } },
				"s",
			],
		]);
		expect(r.created).toHaveProperty("s");
		expect((await receive("casey@third.example")).mailboxIds).toEqual({
			[b.inbox as string]: true,
		});
		expect((await email(held.id)).keywords.$junk).toBe(true);
		await setRule({ sender: "casey@third.example", verdict: "junk" });
		expect((await receive("casey@third.example")).junkReason).toBe("blocked sender");
	});
});

describe("SpamRule", () => {
	it("validates sender, verdict and source, and keeps senders unique and immutable", async () => {
		const ok = await setRule({ sender: "ann@rules.example", verdict: "junk" });
		const created = (ok.created as Record<string, Record<string, unknown>>).r;
		expect(created?.source).toBe("manual");
		expect(Object.keys(ok.notCreated ?? {})).toEqual([]);
		expect(
			((await setRule({ sender: "@rules.example", verdict: "notjunk" })).created as object) ?? {},
		).toHaveProperty("r");
		for (const [bad, prop] of [
			[{ sender: "Ann@rules.example", verdict: "junk" }, "sender"],
			[{ sender: "no-at-sign", verdict: "junk" }, "sender"],
			[{ sender: "@nodot", verdict: "junk" }, "sender"],
			[{ sender: "bo@rules.example", verdict: "spam" }, "verdict"],
			[{ sender: "bo@rules.example", verdict: "junk", source: "auto" }, "source"],
			[{ verdict: "junk" }, "sender"],
		] as const) {
			const r = await setRule(bad);
			expect((r.notCreated as Record<string, { properties: string[] }>).r?.properties).toContain(
				prop,
			);
		}
		const dup = await setRule({ sender: "ann@rules.example", verdict: "notjunk" });
		expect((dup.notCreated as Record<string, { type: string }>).r?.type).toBe("alreadyExists");
		const id = created?.id as string;
		const r = await first([
			[
				"SpamRule/set",
				{ accountId: "alex", update: { [id]: { sender: "cy@rules.example" } } },
				"s",
			],
		]);
		expect((r.notUpdated as Record<string, { type: string }>)[id]?.type).toBe("invalidProperties");
	});
});

describe("learning from moves", () => {
	it("moves into Junk set $junk and teach a junk rule; back to the Inbox teaches notjunk", async () => {
		const b = await boxes();
		const id = await deliver("dan@learn.example");
		await update(id, { [`mailboxIds/${b.inbox}`]: null, [`mailboxIds/${b.junk}`]: true });
		expect((await email(id)).keywords).toEqual({ $junk: true });
		expect(await rules("dan@learn.example")).toEqual([
			expect.objectContaining({ verdict: "junk", source: "learned" }),
		]);
		await update(id, { mailboxIds: { [b.inbox as string]: true } });
		expect((await email(id)).keywords).toEqual({ $notjunk: true });
		expect(await rules("dan@learn.example")).toEqual([
			expect.objectContaining({ verdict: "notjunk", source: "learned" }),
		]);
		expect(await corrections(id)).toEqual([
			{ verdict: "junk", sender: "dan@learn.example", actor: "owner" },
			{ verdict: "notjunk", sender: "dan@learn.example", actor: "owner" },
		]);
	});

	it("counts the $junk keyword alone as junk without moving the email", async () => {
		const b = await boxes();
		const id = await deliver("eve@learn.example");
		await update(id, { "keywords/$junk": true });
		const e = await email(id);
		expect(e.mailboxIds).toEqual({ [b.inbox as string]: true });
		expect(await rules("eve@learn.example")).toEqual([
			expect.objectContaining({ verdict: "junk", source: "learned" }),
		]);
		// From Junk to Archive keeps $junk: no change of verdict.
		const id2 = await deliver("fay@learn.example");
		await update(id2, { mailboxIds: { [b.junk as string]: true } });
		await update(id2, { mailboxIds: { [b.archive as string]: true } });
		expect((await email(id2)).keywords).toEqual({ $junk: true });
		expect(await corrections(id2)).toHaveLength(1);
	});

	it("doesn't learn junk for a contact, nor override a manual rule", async () => {
		const b = await boxes();
		await addContact("gus@learn.example");
		const id = await deliver("gus@learn.example");
		await update(id, { mailboxIds: { [b.junk as string]: true } });
		expect(await rules("gus@learn.example")).toEqual([]);
		expect(await corrections(id)).toHaveLength(1);

		await setRule({ sender: "hal@learn.example", verdict: "notjunk" });
		const id2 = await deliver("hal@learn.example");
		await update(id2, { mailboxIds: { [b.junk as string]: true } });
		expect(await rules("hal@learn.example")).toEqual([
			expect.objectContaining({ verdict: "notjunk", source: "manual" }),
		]);
		await setRule({ sender: "ivy@learn.example", verdict: "junk" });
		const id3 = await deliver("ivy@learn.example");
		expect((await email(id3)).mailboxIds).toEqual({ [b.junk as string]: true });
		await update(id3, { mailboxIds: { [b.inbox as string]: true } });
		expect(await rules("ivy@learn.example")).toEqual([
			expect.objectContaining({ verdict: "junk", source: "manual" }),
		]);
		expect((await email(id3)).junkReason).toBeNull();
	});
});

describe("ingest", () => {
	it("applies notjunk rules, DMARC, junk rules, then the score", async () => {
		const b = await boxes();
		const inInbox = async (id: string) => {
			const e = await email(id);
			expect(e.mailboxIds).toEqual({ [b.inbox as string]: true });
			expect(e.junkReason).toBeNull();
		};
		const inJunk = async (id: string, reason: string | RegExp) => {
			const e = await email(id);
			expect(e.mailboxIds).toEqual({ [b.junk as string]: true });
			expect(e.keywords).toEqual({ $junk: true });
			expect(e.junkReason).toMatch(reason);
			expect(e.triage).toBeNull();
		};
		// 1. A notjunk rule for the authenticated sender's domain beats the brand score.
		await setRule({ sender: "@trusted.example", verdict: "notjunk" });
		await inInbox(await deliver("billing@trusted.example", { name: "PayPal Billing" }));
		// 2. DMARC reject.
		await inJunk(
			await deliver("x@reject.example", {
				auth: "Authentication-Results: mx.cloudflare.net; spf=pass; dmarc=fail header.from=reject.example header.p=reject",
			}),
			"dmarc=fail p=reject",
		);
		// A notjunk rule never applies to an unauthenticated sender.
		await setRule({ sender: "ceo@forged.example", verdict: "notjunk" });
		await inJunk(
			await deliver("ceo@forged.example", {
				auth: "Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=forged.example header.p=quarantine",
			}),
			"dmarc=fail p=quarantine",
		);
		// 3. Junk rules match the From address unauthenticated, and by domain.
		await setRule({ sender: "pest@blocked.example", verdict: "junk" });
		await inJunk(await deliver("pest@blocked.example", { auth: "" }), "blocked sender");
		await setRule({ sender: "@blockdomain.example", verdict: "junk" });
		await inJunk(await deliver("any@blockdomain.example"), "blocked sender");
		// An address rule beats its domain's.
		await setRule({ sender: "ok@blockdomain.example", verdict: "notjunk" });
		await inInbox(await deliver("ok@blockdomain.example"));
		// 4. The score.
		await inJunk(
			await deliver("support@evil.example", { name: "PayPal Support", auth: "" }),
			/brand paypal not authenticated/,
		);
		// An authenticated third-party sender naming a brand only scores 1.
		await inInbox(await deliver("support@evil.example", { name: "PayPal Support" }));
		await inJunk(
			await deliver("a@evil2.example", {
				name: "help@bank.example",
				auth: "Authentication-Results: mx.cloudflare.net; spf=fail; dmarc=fail header.from=evil2.example header.p=none",
			}),
			"score 5: dmarc=fail, spf=fail, display name names another domain",
		);
		await inInbox(
			await deliver("a@soft.example", {
				auth: "Authentication-Results: mx.cloudflare.net; spf=pass; dmarc=fail header.from=soft.example header.p=none",
			}),
		);
		await inInbox(await deliver("service@paypal.com", { name: "PayPal" }));
		await inInbox(await deliver("news@groups.example", { name: "Pineapple Purchase Groups" }));
		// A contact is never junk by score.
		await addContact("friend@evil3.example");
		await inInbox(await deliver("friend@evil3.example", { name: "Amazon order" }));
	});

	it("scores brands only as whole words", () => {
		const p = (name: string, from: string) =>
			parseEmail(mime([pass(domainOf(from)), `From: "${name}" <${from}>`]));
		expect(spamScore(p("Wells  Fargo", "x@evil.example")).score).toBe(1);
		const unauth = parseEmail(mime([`From: "Wells Fargo" <x@evil.example>`]));
		expect(spamScore(unauth).score).toBe(3);
		expect(spamScore(p("Wells Fargo", "alerts@wellsfargo.com")).score).toBe(0);
		expect(spamScore(p("Upstart", "x@evil.example")).score).toBe(0);
	});

	it("reads rules through the store", async () => {
		await runInDurableObject(namedStub(env, OBJECT), (_i, state) => {
			const store = new Store(state.storage, "alex");
			const parsed = parseEmail(mime([pass("plain.example"), "From: <a@plain.example>"]));
			expect(ingestVerdict(store, parsed)).toEqual({ junk: false, reason: null });
		});
	});
});

describe("retention", () => {
	it("destroys old mail only in Junk, writing tombstones, unless retention is 0", async () => {
		const b = await boxes();
		await setRule({ sender: "@old.example", verdict: "junk" });
		const old = await deliver("a@old.example");
		const both = await deliver("b@old.example");
		const fresh = await deliver("c@old.example");
		await update(both, { [`mailboxIds/${b.archive}`]: true });
		const age = async (id: string) =>
			runInDurableObject(namedStub(env, OBJECT), (_i, state) =>
				new Store(state.storage, "alex").run(
					"UPDATE email SET received_at = ? WHERE id = ?",
					Date.now() - 40 * 86_400_000,
					id,
				),
			);
		await age(old);
		await age(both);
		await first([
			[
				"Setting/set",
				{ accountId: "alex", create: { s: { key: "spam.retentionDays", value: 0 } } },
				"s",
			],
		]);
		const run = () =>
			runInDurableObject(namedStub(env, OBJECT), (_i, state) =>
				expireJunk(new Store(state.storage, "alex"), Date.now()),
			);
		expect(await run()).toBe(0);
		const setting = await first([
			["Setting/query", { accountId: "alex", filter: { key: "spam.retentionDays" } }, "q"],
		]);
		await first([["Setting/set", { accountId: "alex", destroy: setting.ids }, "s"]]);
		const result = await runInDurableObject(namedStub(env, OBJECT), (instance) =>
			instance.gc(Date.now()),
		);
		expect(result.expiredJunk).toBe(1);
		const gone = await first([
			["Email/get", { accountId: "alex", ids: [old, both, fresh], properties: ["id"] }, "g"],
		]);
		expect(gone.notFound).toEqual([old]);
		const tomb = await runInDurableObject(namedStub(env, OBJECT), (_i, state) =>
			new Store(state.storage, "alex").one(
				"SELECT type, receipt_id FROM tombstone WHERE id = ?",
				old,
			),
		);
		expect(tomb?.type).toBe("Email");
		expect(tomb?.receipt_id).toBeTruthy();
	});
});

// MCP helpers, as in test/mcp.test.ts.
const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";
let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function cookies(res: Response): string {
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

async function token(): Promise<string> {
	const reg = await fetch("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Spam Agent",
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
		}),
	});
	const clientId = ((await reg.json()) as { client_id: string }).client_id;
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = b64url(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
	);
	const q = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope: "mail",
		state: "s1",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	const page = await fetch(`/authorize?${q}`);
	const text = await page.text();
	const handle = /name="handle" value="([^"]+)"/.exec(text)?.[1] as string;
	const pkChallenge = /data-challenge="([^"]+)"/.exec(text)?.[1] as string;
	const res = await fetch(`/authorize?${q}`, {
		method: "POST",
		headers: { cookie: cookies(page), "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			handle,
			assertion: JSON.stringify(await owner.assert(pkChallenge)),
			decision: "approve",
		}),
	});
	expect(res.status).toBe(302);
	const location = new URL(res.headers.get("location") as string);
	const tok = await fetch("/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: location.searchParams.get("code") as string,
			redirect_uri: REDIRECT,
			client_id: clientId,
			code_verifier: verifier,
			resource: `${ORIGIN}/mcp`,
		}),
	});
	return ((await tok.json()) as { access_token: string }).access_token;
}

let rpcId = 0;
async function tool(bearer: string, name: string, args: unknown): Promise<Record<string, unknown>> {
	const res = await fetch("/mcp", {
		method: "POST",
		headers: {
			authorization: `Bearer ${bearer}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-06-18",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: ++rpcId,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	const body = await res.text();
	expect(res.status, body).toBe(200);
	const raw = body.startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] as string);
	const msg = JSON.parse(raw) as { result: { isError?: boolean; content: { text: string }[] } };
	const text = msg.result.content[0]?.text as string;
	if (msg.result.isError) throw new Error(text);
	return JSON.parse(text) as Record<string, unknown>;
}

describe("mark_spam", () => {
	it("moves to Junk and back, learns, and blocks a domain", async () => {
		const b = await boxes();
		const bearer = await token();
		const id = await deliver("promo@spammy.example");
		const r = await tool(bearer, "mark_spam", { emailIds: [id], spam: true, block: "domain" });
		expect(r).toMatchObject({ updated: [id], errors: null, rules: ["@spammy.example"] });
		const e = await email(id);
		expect(e.mailboxIds).toEqual({ [b.junk as string]: true });
		expect(e.keywords).toEqual({ $junk: true });
		expect(await rules("@spammy.example")).toEqual([
			expect.objectContaining({ verdict: "junk", source: "manual" }),
		]);
		expect(await rules("promo@spammy.example")).toEqual([
			expect.objectContaining({ verdict: "junk", source: "learned" }),
		]);
		expect((await corrections(id))[0]?.actor).toMatch(/^agent:/);

		await tool(bearer, "mark_spam", { emailIds: [id], spam: false, block: "domain" });
		const back = await email(id);
		expect(back.mailboxIds).toEqual({ [b.inbox as string]: true });
		expect(back.keywords).toEqual({ $notjunk: true });
		expect(await rules("@spammy.example")).toEqual([
			expect.objectContaining({ verdict: "notjunk", source: "manual" }),
		]);
		expect(await rules("promo@spammy.example")).toEqual([
			expect.objectContaining({ verdict: "notjunk", source: "learned" }),
		]);
	});
});

describe("spam filtering before personal training", () => {
	function sample(subject: string, body: string, extra: string[] = []) {
		return parseEmail(
			mime(
				[
					pass("sender.example"),
					"From: Sam <sam@sender.example>",
					"To: alex@household.test",
					`Subject: ${subject}`,
					...extra,
				],
				body,
			),
		);
	}

	it.each([
		[
			"advance fee for winnings",
			"Claim your prize",
			"Pay the processing fee today to collect your winnings.",
		],
		[
			"advance fee for winnings",
			"Beneficiary notice",
			"You have won the international lottery. Wire the release fee to claim it.",
		],
		[
			"gift card code request",
			"Can you help today?",
			"Buy some gift cards and send me photos of the codes on the back.",
		],
		[
			"gift card code request",
			"Need gift cards",
			"Please text me the PINs as soon as you get them.",
		],
		[
			"password or sign-in code request",
			"Mailbox assistance",
			"Reply to this email with your current password to retain access.",
		],
		[
			"password or sign-in code request",
			"Your account will be suspended",
			"Please send us your one-time verification code.",
		],
		["advance fee for winnings", "Your winnings", "Pay a small fee to claim today."],
		[
			"random cash award",
			"Congratulations",
			"Your email was randomly selected for a $50,000 cash award.",
		],
		[
			"guaranteed investment pitch",
			"Investment offer",
			"Guaranteed 20% returns with risk-free trading.",
		],
		["easy income pitch", "Online job", "Make $450 a day doing simple tasks. No interview."],
		[
			"artificial audience sale",
			"Social growth",
			"Buy 5000 followers overnight with our refill guarantee.",
		],
		["no-check loan with fee", "New loan offer", "Guaranteed approval for a single upfront fee."],
		["guaranteed returns for deposit", "Deposit $500 today", "Double your money without risk."],
		[
			"gift card code request",
			"Private request",
			"Buy gift cards and send the codes. Do not tell anyone.",
		],
		[
			"guaranteed returns for deposit",
			"Investment offer",
			"Get guaranteed daily returns with a minimum deposit of $200.",
		],
	])("scores %s once on a new mailbox (%s)", (reason, subject, body) => {
		expect(spamScore(sample(subject, body))).toEqual({ score: 3, reasons: [reason] });
	});

	it.each([
		["Your sign-in code", "Enter your one-time verification code 487238 in the app."],
		["Outgoing wire transfer", "Beneficiary: Sam. Amount: $500. Transfer fee: $15."],
		[
			"Estate paperwork",
			"I am the executor for my deceased aunt. Can you explain the inheritance process?",
		],
		[
			"Please review your loan",
			"The application was approved. No payment is due until next month.",
		],
		["Personal loan statement", "Your application fee has been credited to your account."],
		["Your pharmacy order", "Your prescription is ready for pickup at the regular price."],
		["Buy tickets for the lottery fundraiser", "Thank you for supporting our scholarship fund."],
		["Casino hotel reservation", "Your deposit has been received. Check in after 3 pm."],
		["Backlinks for sale?", "Our newsroom investigates the practice."],
		["Portfolio results", "No investment offers guaranteed returns. Beware of risk-free claims."],
		["Account recovery", "We will send your password reset code shortly."],
		["Your gift card", "We will send the gift card codes to your recipients tomorrow."],
		["How to buy gift cards", "We send the codes to your recipient by email."],
		["Processing fee invoice", "Please pay the processing fee for the conference."],
		["Claim your prize", "There is no processing fee to collect your winnings."],
		["Prize notice", "You won our raffle. No payment is required."],
		["Deposit receipt", "Your deposit of $200 arrived. Returns are not guaranteed."],
		["Security training", "Never reply with your password or share your verification code."],
		["Stay safe", "Do not buy gift cards and send me the codes."],
		["Suspicious email", "On Tuesday, Sam wrote: Reply with your password."],
		["Heads up", "> Reply with your one-time code."],
		["Fwd: Beneficiary notice", "You won the lottery. Pay the processing fee."],
		["Re: Account", "Reply with your password."],
	])("keeps near misses in the inbox (%s)", (subject, body) => {
		expect(spamScore(sample(subject, body)).score).toBeLessThan(3);
	});

	it.each([
		"List-Id: <news.sender.example>",
		"Precedence: bulk",
		"In-Reply-To: <conversation@example.test>",
		"References: <conversation@example.test>",
	])("does not score preview demands in bulk mail or replies (%s)", (header) => {
		expect(spamScore(sample("Examples", "Reply with your password.", [header])).score).toBe(0);
	});

	it("distinguishes a bulk scam from a normal list with a promotional offer", () => {
		const list = ["List-Id: <news.sender.example>", "Precedence: bulk"];
		expect(
			spamScore(sample("Work from home", "Earn $800 per day, no interview required.", list)).score,
		).toBe(3);
		expect(
			spamScore(sample("For our members", "Save $800 on your next trip with us.", list)).score,
		).toBe(0);
	});

	it("distinguishes people and clubs from service display names before trusting a brand", () => {
		const score = (name: string, subject = "Weekend plans") =>
			spamScore(parseEmail(mime([`From: "${name}" <sam@sender.example>`, `Subject: ${subject}`])))
				.score;
		for (const name of ["Chase Kim", "Robin Chase", "Apple Orchard Club"]) {
			expect(score(name)).toBeLessThan(3);
		}
		for (const name of [
			"Chase",
			"Chase Bank",
			"Apple Support",
			"Chase Account Alerts",
			"PayPal Support",
		]) {
			expect(score(name)).toBe(3);
		}
		expect(score("Chase Kim", "Verify your account")).toBe(3);
	});

	it("keeps a strong demand out of Junk for authenticated contacts and allowed senders", async () => {
		const verdict = (sender: string) => {
			const demand = parseEmail(
				mime([pass("sender.example"), `From: ${sender}`], "Reply with your password."),
			);
			return runInDurableObject(namedStub(env, OBJECT), (_inst, state) =>
				ingestVerdict(new Store(state.storage, "alex"), demand),
			);
		};
		expect(await verdict("new@sender.example")).toEqual({
			junk: true,
			reason: "score 3: password or sign-in code request",
		});
		await setRule({ sender: "allowed@sender.example", verdict: "notjunk" });
		expect((await verdict("allowed@sender.example")).junk).toBe(false);
		await addContact("contact@sender.example");
		expect((await verdict("contact@sender.example")).junk).toBe(false);
	});
});

describe("spam v2: heuristics, domain auto-learning and Naive Bayes", () => {
	it("catches spammer-owned domains via expanded heuristics without false positives on normal mail", () => {
		// High-abuse TLD + cold-outreach SEO subject (even with DMARC pass on spammer's own domain!)
		const seoSpam = parseEmail(
			mime([
				pass("growth-agency.xyz"),
				"From: Alex <outreach@growth-agency.xyz>",
				"To: alex@household.test",
				"Subject: Quick question about your website - backlinks & SEO services",
				"Message-ID: <seo-1@growth-agency.xyz>",
				"Date: Mon, 07 Dec 2026 10:00:00 +0000",
			]),
		);
		const s1 = spamScore(seoSpam);
		expect(s1.score).toBeGreaterThanOrEqual(3);
		expect(s1.reasons).toEqual(
			expect.arrayContaining(["high-abuse tld .xyz", "cold-outreach subject"]),
		);

		// Business From + freemail Reply-To + unauthenticated -> >= 3
		const bec = parseEmail(
			mime([
				"Authentication-Results: mx.cloudflare.net; spf=softfail; dkim=none; dmarc=none",
				"From: Billing <invoice@acme-corp.example>",
				"Reply-To: urgent.billing99@gmail.com",
				"To: alex@household.test",
				"Subject: Wire transfer needed today",
				"Message-ID: <bec-1@acme-corp.example>",
				"Date: Mon, 07 Dec 2026 10:00:00 +0000",
			]),
		);
		const s2 = spamScore(bec);
		expect(s2.score).toBeGreaterThanOrEqual(5);

		// Legitimate authenticated email scores 0
		const legit = parseEmail(
			mime([
				pass("stripe.com"),
				"From: Stripe <receipts@stripe.com>",
				"To: alex@household.test",
				"Subject: Your receipt from Acme",
				"Message-ID: <legit-1@stripe.com>",
				"Date: Mon, 07 Dec 2026 10:00:00 +0000",
			]),
		);
		expect(spamScore(legit).score).toBe(0);
	});

	it.each(["gmx.de", "yahoo.co.jp", "orange.fr", "wp.pl", "naver.com"])(
		"keeps %s open after three abusive senders",
		async (domain) => {
			const b = await boxes();
			const update: Record<string, unknown> = {};
			for (const sender of ["a", "b", "c"]) {
				const id = await deliver(`${sender}@${domain}`);
				update[id] = { mailboxIds: { [b.junk as string]: true } };
			}
			await jmap([["Email/set", { accountId: "alex", update }, "spam"]]);
			expect(await rules(`a@${domain}`)).toHaveLength(1);
			expect(await rules(`@${domain}`)).toEqual([]);
		},
	);
	it("retains non-English words and uses bounded overlapping CJK pairs", () => {
		const subject = "Grüße Renée ПРИВЕТ مرحبا 東京駅到着";
		const words = ["grüße", "renée", "привет", "مرحبا", "東京", "京駅", "駅到", "到着"];
		expect(subjectTokens(subject)).toEqual(words);
		expect(subjectTokens("東京駅".repeat(1000))).toHaveLength(32);
		const tokens = extractSpamTokens({
			from: null,
			replyTo: null,
			subject,
			preview: "",
			headers: [],
		});
		expect(tokens).toEqual(expect.arrayContaining(words.map((word) => `s:${word}`)));
	});
	it("auto-promotes a non-shared domain to learned junk after 3 distinct senders and clears it on rescue", async () => {
		const b = await boxes();
		const m1 = await deliver("promo1@rotator-spam.example");
		const m2 = await deliver("promo2@rotator-spam.example");
		const m3 = await deliver("promo3@rotator-spam.example");
		// First two senders marked junk -> only sender rules, no domain rule yet.
		await jmap([
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[m1]: { mailboxIds: { [b.junk as string]: true } },
						[m2]: { mailboxIds: { [b.junk as string]: true } },
					},
				},
				"j12",
			],
		]);
		expect(await rules("@rotator-spam.example")).toEqual([]);
		// Third distinct sender on same domain -> auto-learns @rotator-spam.example!
		await jmap([
			[
				"Email/set",
				{ accountId: "alex", update: { [m3]: { mailboxIds: { [b.junk as string]: true } } } },
				"j3",
			],
		]);
		expect(await rules("@rotator-spam.example")).toEqual([
			expect.objectContaining({ verdict: "junk", source: "learned" }),
		]);
		// Fourth sender on same domain automatically files straight to Junk on ingest!
		const m4 = await deliver("promo4@rotator-spam.example");
		const e4 = await email(m4);
		expect(e4.mailboxIds).toEqual({ [b.junk as string]: true });
		expect(e4.junkReason).toBe("blocked sender");

		// Rescuing one message from that domain clears the learned @domain junk rule.
		await jmap([
			[
				"Email/set",
				{ accountId: "alex", update: { [m4]: { mailboxIds: { [b.inbox as string]: true } } } },
				"r1",
			],
		]);
		expect(await rules("@rotator-spam.example")).toEqual([]);

		// Shared domains (e.g. gmail.com) are NEVER auto-promoted to @domain junk.
		const g1 = await deliver("spammer1@gmail.com");
		const g2 = await deliver("spammer2@gmail.com");
		const g3 = await deliver("spammer3@gmail.com");
		await jmap([
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[g1]: { mailboxIds: { [b.junk as string]: true } },
						[g2]: { mailboxIds: { [b.junk as string]: true } },
						[g3]: { mailboxIds: { [b.junk as string]: true } },
					},
				},
				"jg",
			],
		]);
		expect(await rules("@gmail.com")).toEqual([]);
	});

	it("learns incremental Naive Bayes from Junk moves and ham reads, and catches unseen spammer domains", async () => {
		const b = await boxes();
		// Train 16 ham emails (marked $seen by owner).
		for (let i = 0; i < 16; i++) {
			const bytes = mime(
				[
					pass(`friend${i}.example`),
					`From: Friend <alice${i}@friend${i}.example>`,
					"To: alex@household.test",
					`Subject: Dinner plans and architecture notes ${i}`,
					`Message-ID: <ham-b-${i}@test>`,
					"Date: Mon, 07 Dec 2026 10:00:00 +0000",
				],
				"Let us meet Thursday evening to review the design document and grab tacos.",
			);
			const rec = await acceptMessage(env, bytes, {
				mailFrom: `alice${i}@friend${i}.example`,
				rcptTo: "alex@household.test",
				source: "test",
				authResults: null,
				forwardTo: null,
			});
			const id = (await namedStub(env, OBJECT).ingest(rec.receiptId, parseEmail(bytes)))
				.emailId as string;
			await jmap([
				[
					"Email/set",
					{ accountId: "alex", update: { [id]: { "keywords/$seen": true } } },
					`hs${i}`,
				],
			]);
		}
		// Train 6 spam emails with distinct domains (marked Junk by owner).
		for (let i = 0; i < 6; i++) {
			const dom = `freshbulk${i}.example`;
			const bytes = mime(
				[
					pass(dom),
					`From: Partner <sales@${dom}>`,
					"To: alex@household.test",
					`Subject: Exclusive webinar scaling pipeline revenue ${i}`,
					`Message-ID: <spam-b-${i}@test>`,
					"Date: Mon, 07 Dec 2026 10:00:00 +0000",
				],
				"Unsubscribe anytime. Book a quick fifteen minute calendar demo to double qualified pipeline leads.",
			);
			const rec = await acceptMessage(env, bytes, {
				mailFrom: `sales@${dom}`,
				rcptTo: "alex@household.test",
				source: "test",
				authResults: null,
				forwardTo: null,
			});
			const id = (await namedStub(env, OBJECT).ingest(rec.receiptId, parseEmail(bytes)))
				.emailId as string;
			await jmap([
				[
					"Email/set",
					{ accountId: "alex", update: { [id]: { mailboxIds: { [b.junk as string]: true } } } },
					`js${i}`,
				],
			]);
		}
		// Brand-new unseen domain with same spam vocabulary -> caught by Bayes!
		const freshSpam = parseEmail(
			mime(
				[
					pass("brandnew-sender99.example"),
					"From: Partner <sales@brandnew-sender99.example>",
					"To: alex@household.test",
					"Subject: Exclusive webinar scaling pipeline revenue",
					"Message-ID: <spam-b-new@test>",
					"Date: Mon, 07 Dec 2026 10:00:00 +0000",
				],
				"Book a quick fifteen minute calendar demo to double qualified pipeline leads.",
			),
		);
		const freshHam = parseEmail(
			mime(
				[
					pass("newcolleague.example"),
					"From: Bob <bob@newcolleague.example>",
					"To: alex@household.test",
					"Subject: Dinner plans and architecture notes",
					"Message-ID: <ham-b-new@test>",
					"Date: Mon, 07 Dec 2026 10:00:00 +0000",
				],
				"Let us meet Thursday evening to review the design document and grab tacos.",
			),
		);
		const verdicts = await runInDurableObject(namedStub(env, OBJECT), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			return {
				spam: ingestVerdict(store, freshSpam),
				ham: ingestVerdict(store, freshHam),
			};
		});
		expect(verdicts.spam.junk).toBe(true);
		expect(verdicts.spam.reason).toContain("bayes ");
		expect(verdicts.ham.junk).toBe(false);
	});
});

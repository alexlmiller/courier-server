// Review round 10, sending: idempotency aliases, Sent copy problems, inline parts, device tokens,
// spam learning and blocking, correspondents, Junk at job time, single From, SMTP reply codes,
// envelope projection, pre-transport failures, bare CR, part extraction, orphan blobs, GC and
// MCP auditing.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { blobIdFor, readBlob, writeBlob } from "../src/account/blobs";
import { referenced } from "../src/account/gc";
import {
	builderFromSnapshot,
	MAX_REQUEUES,
	mimeFromSnapshot,
	runSend,
	type SendDeps,
	type SmtpDeps,
} from "../src/account/outbound";
import { dotStuff, type SmtpSocket } from "../src/account/smtp";
import { singleFrom } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { alertText } from "../src/alert";
import { runImipIn } from "../src/dav/imip";
import { acceptMessage } from "../src/ingest/accept";
import { normalizeDeviceTokens } from "../src/jmap/devices";
import { expireJunk, retentionDays, spamScore } from "../src/jmap/spam";
import { buildEmail, parseEmail, partBytes, partsBytes } from "../src/mailcore";
import { runAlert } from "../src/push/alert";
import { forgetProviderToken, providerToken } from "../src/push/apns";
import { isContact } from "../src/push/policy";
import { base64, newId } from "../src/util/ids";
import { type Authenticator, addPasskey } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
type Args = Record<string, unknown>;
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/tracking",
	"https://alexmiller.net/jmap/settings",
	"https://alexmiller.net/jmap/spam",
	"https://alexmiller.net/jmap/apns",
];
const AGENT = {
	kind: "agent" as const,
	clientId: "c-r10",
	clientName: "Round 10",
	tool: "t",
	grantId: "g-r10",
};

async function jmap(object: string, methodCalls: unknown[], actor: Args = { kind: "owner" }) {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, actor as never);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string, name?: string): Args {
	const hit = r.find(([n, , c]) => c === id && n !== "error" && (!name || n === name));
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
	const role = (x: string) => boxes.find((b) => b.role === x)?.id as string;
	return {
		identityId: identities.find((i) => i.email === "alex@household.test")?.id as string,
		drafts: role("drafts"),
		inbox: role("inbox"),
		junk: role("junk"),
		trash: role("trash"),
		archive: role("archive"),
	};
}

function draft(drafts: string, to = ["ann@example.com"], html = false) {
	return {
		mailboxIds: { [drafts]: true },
		keywords: { $draft: true },
		from: [{ name: "Alex", email: "alex@household.test" }],
		to: to.map((email) => ({ email })),
		subject: "Round 10",
		bodyValues: { b: { value: html ? "<html><body><p>Hi</p></body></html>" : "Hi" } },
		[html ? "htmlBody" : "textBody"]: [{ partId: "b", type: html ? "text/html" : "text/plain" }],
	};
}

/** Creates one submission; returns the whole EmailSubmission/set response. */
async function submitRaw(
	object: string,
	extra: Args = {},
	o: { to?: string[]; html?: boolean } = {},
): Promise<Args> {
	const { identityId, drafts } = await setup(object);
	const r = await jmap(object, [
		["Email/set", { accountId: "alex", create: { a: draft(drafts, o.to, o.html) } }, "d"],
		[
			"EmailSubmission/set",
			{ accountId: "alex", create: { a: { identityId, emailId: "#a", ...extra } } },
			"s",
		],
	]);
	return pick(r, "s");
}

async function submit(object: string, extra: Args = {}, o: { to?: string[]; html?: boolean } = {}) {
	const s = await submitRaw(object, extra, o);
	const id = (s.created as Record<string, { id: string }> | null)?.a?.id;
	if (!id) throw new Error(JSON.stringify(s));
	return id;
}

function service() {
	const sent: Args[] = [];
	const email = {
		send: async (m: Args) => {
			sent.push(m);
			return { messageId: `<cf-${sent.length}@cf>` };
		},
	} as unknown as SendEmail;
	return { sent, email };
}

const deps = (store: Store, email = service().email): SendDeps => ({
	store,
	bucket: env.BLOBS,
	email,
	sendEnabled: true,
});

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

describe("Codex P1-8: idempotency aliases are claimed in the creating transaction", () => {
	it("an alias matches like the key, and a create claims its aliases", async () => {
		const object = "r10-alias";
		const first = await submit(object, {
			idempotencyKey: "op:day2",
			idempotencyAliases: ["op:day1"],
		});
		// The next day's call: its own key, and the previous day's as an alias.
		const next = await submitRaw(object, {
			idempotencyKey: "op:day3",
			idempotencyAliases: ["op:day2"],
		});
		expect((next.created as Record<string, { id: string }>).a?.id).toBe(first);
		// The previous day's call: its key was claimed as an alias.
		const prev = await submitRaw(object, { idempotencyKey: "op:day1" });
		expect((prev.created as Record<string, { id: string }>).a?.id).toBe(first);
		for (const bad of [["a", "b", "c", "d", "e"], [""], [7]]) {
			const r = await submitRaw(object, { idempotencyKey: "op:bad", idempotencyAliases: bad });
			expect((r.notCreated as Record<string, Args>).a).toMatchObject({
				type: "invalidProperties",
				properties: ["idempotencyAliases"],
			});
		}
		const keyless = await submitRaw(object, { idempotencyAliases: ["x"] });
		expect((keyless.notCreated as Record<string, Args>).a?.type).toBe("invalidProperties");
	});

	it("Codex P3: a repeat of a hidden (destroyed) submission reports it as destroyed", async () => {
		const object = "r10-hidden-repeat";
		const id = await submit(object, { idempotencyKey: "k-hidden", track: true }, { html: true });
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			await runSend(deps(new Store(state.storage, "alex")), id);
		});
		await jmap(object, [["EmailSubmission/set", { accountId: "alex", destroy: [id] }, "x"]]);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			expect(
				new Store(state.storage, "alex").one("SELECT hidden FROM outbox WHERE id = ?", id),
			).toEqual({ hidden: 1 });
		});
		const again = await submitRaw(object, { idempotencyKey: "k-hidden" });
		expect((again.created as Record<string, Args>).a).toMatchObject({
			id,
			undoStatus: "final",
			track: false,
			trackingState: "notTracked",
		});
	});
});

describe("Codex P1-9: a dead Sent copy job is kept and surfaced", () => {
	it("keeps the hidden row and blob, alerts once, and can be retried or discarded", async () => {
		const object = "r10-sentcopy";
		const ids = [await submit(object), await submit(object)];
		await runInDurableObject(namedStub(env, object), async (instance: AccountDO, state) => {
			const store = new Store(state.storage, "alex");
			for (const id of ids) await runSend(deps(store), id);
			store.run("UPDATE job SET state = 'dead', last_error = 'R2 down' WHERE kind = 'sentcopy'");
			store.run("UPDATE outbox SET hidden = 1");
			await instance.gc();
			for (const id of ids)
				expect(store.one("SELECT 1 AS x FROM outbox WHERE id = ?", id)).toBeTruthy();
			const blob = store.one<{ blob_id: string }>("SELECT blob_id FROM outbox LIMIT 1")?.blob_id;
			expect(referenced(store, blob as string)).toBe(true);

			const listed = (await instance.listSentCopyProblems()).problems;
			expect(listed.map((p) => p.submissionId).sort()).toEqual([...ids].sort());
			const report = await instance.tick();
			expect(report.sentCopies).toHaveLength(2);
			expect(alertText({ ...report, overdueMs: 0, backupError: null })).toMatch(
				/2 sent message\(s\) have no Sent copy[\s\S]*R2 down/,
			);
			await instance.markSentCopiesAlerted(listed);
			expect((await instance.tick()).sentCopies).toEqual([]);

			expect(await instance.resolveSentCopy(ids[0] as string, "retry")).toBe(true);
			expect(
				store.one(
					"SELECT 1 AS x FROM job WHERE kind = 'sentcopy' AND state = 'pending' AND json_extract(payload, '$.submissionId') = ?",
					ids[0] as string,
				),
			).toBeTruthy();
			expect(await instance.resolveSentCopy(ids[1] as string, "discard")).toBe(true);
			expect(store.one("SELECT 1 AS x FROM outbox WHERE id = ?", ids[1] as string)).toBeUndefined();
			expect(await instance.resolveSentCopy(ids[1] as string, "discard")).toBe(false);
			expect((await instance.listSentCopyProblems()).problems).toEqual([]);
		});
	});
});

/** multipart/mixed: a text body and an inline PDF with no Content-ID (Apple Mail). */
const INLINE_NO_CID = enc(
	[
		"From: Alex <alex@household.test>",
		"To: ann@example.com",
		"Subject: Inline",
		"Message-ID: <inline-1@household.test>",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b1"',
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"See attached.",
		"--b1",
		"Content-Type: application/pdf; name=doc.pdf",
		"Content-Disposition: inline; filename=doc.pdf",
		"Content-Transfer-Encoding: base64",
		"",
		base64(enc("%PDF-1.4 fake")),
		"--b1",
		"Content-Type: text/plain; charset=iso-8859-1",
		"Content-Disposition: attachment; filename=notes.txt",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"caf=E9 line one=",
		"still one",
		"--b1--",
		"",
	].join("\r\n"),
);

describe("agy P1-4: an inline part without a valid cid", () => {
	it("goes as an attachment in the Sent copy, the SMTP message and the Email Service request", () => {
		const parsed = parseEmail(INLINE_NO_CID);
		const pdf = parsed.parts.find((p) => p.type === "application/pdf");
		expect(pdf?.disposition).toBe("inline");
		expect(parsed.attachments).toContain(pdf?.partId);
		const mime = mimeFromSnapshot(INLINE_NO_CID, parsed, {
			messageId: "copy-1@household.test",
			includeBcc: true,
		});
		const copy = parseEmail(mime);
		expect(copy.parts.find((p) => p.type === "application/pdf")?.disposition).toBe("attachment");
		const builder = builderFromSnapshot(INLINE_NO_CID, parsed, {
			mailFrom: { email: "alex@household.test", parameters: null },
			rcptTo: [{ email: "ann@example.com", parameters: null }],
		}) as unknown as { attachments: { disposition: string; filename: string }[] };
		expect(builder.attachments.map((a) => a.disposition)).toEqual(["attachment", "attachment"]);
	});
});

describe("Codex P2: one parse per message for its parts", () => {
	it("partsBytes decodes each part as partBytes does", () => {
		const built = buildEmail({
			messageId: "parts-1@household.test",
			from: [{ name: null, email: "alex@household.test" }],
			to: [{ name: null, email: "ann@example.com" }],
			sentAt: 1_800_000_000,
			textBody: "Body text",
			htmlBody: "<p>Body</p>",
			attachments: [
				{ type: "application/octet-stream", name: "a.bin", data: base64(enc("\0\x01binary")) },
				{ type: "text/plain", name: "b.txt", data: base64(enc("plain\r\ntext\r\n")) },
				{ type: "image/png", name: "c.png", cid: "c1@x", inline: true, data: base64(enc("PNG")) },
			],
		});
		for (const raw of [built, INLINE_NO_CID]) {
			const parsed = parseEmail(raw);
			const ids = parsed.parts.map((p) => p.partId);
			const got = partsBytes(raw, parsed, ids);
			for (const id of ids)
				expect([...(got.get(id) ?? [])], `part ${id}`).toEqual([...partBytes(raw, id)]);
		}
	});
});

describe("agy P1-5, Codex P2, agy P3-4: device tokens and provider tokens", () => {
	it("keeps the oldest device of a token whatever the case of the others", async () => {
		const object = "r10-devices";
		const token = "ab".repeat(32);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const row = (id: string, t: string, created: number) =>
				store.run(
					"INSERT INTO x_object (type, id, data, created, updated) VALUES ('PushDevice', ?, ?, ?, ?)",
					id,
					JSON.stringify({
						deviceToken: t,
						bundleId: "net.alexmiller.courier",
						environment: "production",
						alertLevel: "important",
						grantId: null,
					}),
					created,
					created,
				);
			row("dupper", token.toUpperCase(), 1);
			row("dlower", token, 2);
			row("dmixed", `AB${token.slice(2)}`, 3);
			normalizeDeviceTokens(store);
			expect(
				store.all(
					"SELECT id, json_extract(data, '$.deviceToken') AS t FROM x_object WHERE type = 'PushDevice'",
				),
			).toEqual([{ id: "dupper", t: token }]);
		});
	});

	it("mints one provider token for parallel cold-cache callers", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
		])) as CryptoKeyPair;
		const pkcs8 = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = { key: btoa(String.fromCharCode(...pkcs8)), keyId: "K10", teamId: "T10" };
		forgetProviderToken();
		const tokens = await Promise.all([providerToken(cfg), providerToken(cfg), providerToken(cfg)]);
		expect(new Set(tokens).size).toBe(1);
	});
});

// Inbound mail for the spam tests, on the account object "alex".
const pass = (domain: string) =>
	`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=${domain}`;
let seq = 0;
async function deliver(
	from: string | string[],
	extra: string[] = [],
	body = "Hello.",
): Promise<string> {
	const froms = Array.isArray(from) ? from : [from];
	const domain = (froms[0] as string).slice((froms[0] as string).indexOf("@") + 1);
	const bytes = enc(
		`${[
			pass(domain),
			...froms.map((f) => `From: <${f}>`),
			"To: alex@household.test",
			`Subject: Message ${++seq}`,
			`Message-ID: <r10-${seq}.${Date.now()}@test>`,
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			...extra,
			...(extra.some((h) => /^content-type:/i.test(h))
				? []
				: ["Content-Type: text/plain; charset=utf-8"]),
			"",
			body,
		].join("\r\n")}\r\n`,
	);
	const rec = await acceptMessage(env, bytes, {
		mailFrom: froms[0] as string,
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	return (await namedStub(env, "alex").ingest(rec.receiptId, parseEmail(bytes))).emailId as string;
}

async function emailOf(id: string) {
	const r = await jmap("alex", [
		[
			"Email/get",
			{ accountId: "alex", ids: [id], properties: ["mailboxIds", "keywords", "junkReason"] },
			"g",
		],
	]);
	return (pick(r, "g").list as Args[])[0] as {
		mailboxIds: Args;
		keywords: Args;
		junkReason: string | null;
	};
}

async function update(id: string, patch: Args): Promise<Args> {
	const r = pick(
		await jmap("alex", [["Email/set", { accountId: "alex", update: { [id]: patch } }, "s"]]),
		"s",
	);
	expect(r.notUpdated).toEqual({});
	return (r.updated as Args)[id] as Args;
}

const inAlex = <T>(fn: (store: Store, instance: AccountDO) => T | Promise<T>) =>
	runInDurableObject(namedStub(env, "alex"), (instance: AccountDO, state) =>
		fn(new Store(state.storage, "alex"), instance),
	);
const rulesFor = (sender: string) =>
	inAlex((store) =>
		store.all(
			"SELECT json_extract(data, '$.verdict') AS verdict, json_extract(data, '$.source') AS source FROM x_object WHERE type = 'SpamRule' AND json_extract(data, '$.sender') = ?",
			sender,
		),
	);
const corrections = (id: string) =>
	inAlex((store) =>
		store.all("SELECT verdict, sender FROM spam_correction WHERE email_id = ?", id),
	);

describe("agy P1-7, agy P2-6: learning from moves", () => {
	it("Junk to Trash without $notjunk is disposal: $junk stays, nothing is learned", async () => {
		const b = await setup("alex");
		const id = await deliver("pest@dispose.example");
		expect(await update(id, { mailboxIds: { [b.junk]: true } })).toEqual({
			keywords: { $junk: true },
		});
		expect(await corrections(id)).toHaveLength(1);
		// A client that clears $junk while trashing.
		expect(await update(id, { mailboxIds: { [b.trash]: true }, "keywords/$junk": null })).toEqual({
			keywords: { $junk: true },
		});
		expect((await emailOf(id)).keywords).toEqual({ $junk: true });
		expect(await corrections(id)).toHaveLength(1);
		expect(await rulesFor("pest@dispose.example")).toEqual([
			{ verdict: "junk", source: "learned" },
		]);

		// Pre-existing junk without the keyword: Junk to Archive keeps it junk.
		const old = await deliver("old@dispose.example");
		await update(old, { mailboxIds: { [b.junk]: true } });
		await inAlex((store) => store.run("DELETE FROM email_keyword WHERE email_id = ?", old));
		await update(old, { mailboxIds: { [b.archive]: true } });
		expect((await emailOf(old)).keywords).toEqual({ $junk: true });
		expect(await corrections(old)).toHaveLength(1);

		// $notjunk with the move is a rescue.
		const saved = await deliver("ok@dispose.example");
		await update(saved, { mailboxIds: { [b.junk]: true } });
		expect(
			await update(saved, { mailboxIds: { [b.archive]: true }, "keywords/$notjunk": true }),
		).toEqual({ keywords: { $notjunk: true } });
		expect(await corrections(saved)).toHaveLength(2);
	});

	it("keyword-only transitions strip the opposite keyword and report it", async () => {
		const id = await deliver("kw@strip.example");
		expect(await update(id, { "keywords/$junk": true })).toBeNull();
		expect(await update(id, { "keywords/$notjunk": true })).toEqual({
			keywords: { $notjunk: true },
		});
		expect((await emailOf(id)).keywords).toEqual({ $notjunk: true });
		expect((await corrections(id)).map((c) => (c as Args).verdict)).toEqual(["junk", "notjunk"]);
	});

	it("returns junkReason when a rescue clears it", async () => {
		const b = await setup("alex");
		await jmap("alex", [
			[
				"SpamRule/set",
				{ accountId: "alex", create: { r: { sender: "@reason.example", verdict: "junk" } } },
				"r",
			],
		]);
		const id = await deliver("x@reason.example");
		expect((await emailOf(id)).junkReason).toBe("blocked sender");
		expect(await update(id, { mailboxIds: { [b.inbox]: true } })).toEqual({
			keywords: { $notjunk: true },
			junkReason: null,
		});
	});

	it("never learns junk for the owner's own address", async () => {
		const b = await setup("alex");
		const id = await deliver("alex@household.test");
		await update(id, { mailboxIds: { [b.junk]: true } });
		expect(await corrections(id)).toHaveLength(1);
		expect(await rulesFor("alex@household.test")).toEqual([]);
	});

	it("Codex P2 / agy P2-6d: learns nothing from a message with two From fields", async () => {
		const b = await setup("alex");
		const id = await deliver(["boss@twofrom.example", "boss@twofrom.example"]);
		await update(id, { mailboxIds: { [b.junk]: true } });
		expect(await corrections(id)).toEqual([{ verdict: "junk", sender: null }]);
		expect(await rulesFor("boss@twofrom.example")).toEqual([]);
		const parsed = parseEmail(
			enc("From: a@x.example\r\nFrom: b@y.example\r\nSubject: s\r\n\r\nbody\r\n"),
		);
		expect(singleFrom(parsed)).toBeNull();
		expect(singleFrom({ ...parsed, fromCount: undefined as never })).toBeNull();
	});
});

describe("agy P1-6, Codex P2, agy P2-6e: mark_spam's block", () => {
	it("writes rules for more than 32 senders in one call and reports only confirmed ones", async () => {
		const ids: string[] = [];
		for (let i = 0; i < 34; i++) ids.push(await deliver(`s${i}@bulk${i}.example`));
		const twoFrom = await deliver(["a@twin.example", "b@twin.example"]);
		const own = await deliver("alex@household.test");
		const out = await namedStub(env, "alex").spamBlock([...ids, twoFrom, own], "junk", "sender", {
			...AGENT,
			tool: "mark_spam",
		});
		expect(out.rules).toHaveLength(34);
		expect(out.errors).toEqual([]);
		expect(out.skipped.map((s) => s.emailId)).toEqual([twoFrom, own]);
		expect(await rulesFor("s33@bulk33.example")).toEqual([{ verdict: "junk", source: "manual" }]);
		const audit = await inAlex((store) =>
			store.one<{ methods: string; error: string | null }>(
				"SELECT methods, error FROM x_audit WHERE tool = 'mark_spam' ORDER BY at DESC, rowid DESC LIMIT 1",
			),
		);
		expect(audit?.methods).toContain("SpamRule/block");
		expect(audit?.error).toBeNull();
	});
});

describe("Codex P2 / agy P3-2: spam.retentionDays", () => {
	it("reserves retention changes for the mailbox owner", async () => {
		const set = async (args: Args, actor: Args = AGENT) =>
			pick(await jmap("alex", [["Setting/set", { accountId: "alex", ...args }, "s"]], actor), "s");
		const create = { s: { key: "spam.retentionDays", value: 7 } };
		expect(await set({ create })).toMatchObject({ notCreated: { s: { type: "forbidden" } } });
		const created = await set({ create }, { kind: "owner" });
		const id = ((created.created as Args).s as { id: string }).id;
		for (const patch of [{}, { value: 1 }])
			expect(await set({ update: { [id]: patch } })).toMatchObject({
				notUpdated: { [id]: { type: "forbidden" } },
			});
		expect(await set({ destroy: [id] })).toMatchObject({
			notDestroyed: { [id]: { type: "forbidden" } },
		});
		await set({ destroy: [id] }, { kind: "owner" });
	});
	it("is validated on create and update; an invalid stored value suspends deletion", async () => {
		const set = (call: Args) =>
			jmap("alex", [["Setting/set", { accountId: "alex", ...call }, "s"]]).then((r) =>
				pick(r, "s"),
			);
		for (const value of ["0", -1, 1.5, 2 ** 60, null])
			expect(
				((await set({ create: { s: { key: "spam.retentionDays", value } } })).notCreated as Args).s,
			).toMatchObject({ type: "invalidProperties", properties: ["value"] });
		const created = await set({ create: { s: { key: "spam.retentionDays", value: 7 } } });
		const id = ((created.created as Args).s as { id: string }).id;
		expect(
			((await set({ update: { [id]: { value: "7" } } })).notUpdated as Args)[id],
		).toMatchObject({ type: "invalidProperties" });
		await inAlex((store) => {
			expect(retentionDays(store)).toBe(7);
			store.run(
				"UPDATE x_object SET data = json_set(data, '$.value', '0') WHERE type = 'Setting' AND id = ?",
				id,
			);
			expect(retentionDays(store)).toBeNull();
			expect(expireJunk(store, Date.now() + 1e12)).toBe(0);
		});
		await set({ destroy: [id] });
		await inAlex((store) => expect(retentionDays(store)).toBe(30));
	});
});

describe("agy P2-6d, agy P3-2: the score", () => {
	const p = (from: string, auth = true) => {
		const address = /<([^>]+)>/.exec(from)?.[1] ?? from;
		const domain = address.slice(address.lastIndexOf("@") + 1);
		return parseEmail(enc(`${auth ? `${pass(domain)}\r\n` : ""}From: ${from}\r\n\r\nx\r\n`));
	};
	it("checks every From address and matches a brand by a label of the registrable domain", () => {
		expect(spamScore(p(`a@x.example, "help@bank.example" <b@y.example>`, false)).reasons).toContain(
			"display name names another domain",
		);
		expect(spamScore(p(`"PayPal" <x@paypal-verify.example>`)).reasons).toEqual([
			"brand paypal from paypal-verify.example",
		]);
		expect(spamScore(p(`"PayPal" <x@paypal.evil.example>`)).score).toBe(1);
		expect(spamScore(p(`"PayPal" <x@mail.paypal.com>`)).score).toBe(0);
		expect(spamScore(p(`"PayPal" <x@paypal.co.uk>`)).score).toBe(0);
	});
});

describe("Codex P2: correspondents", () => {
	it("only an accepted send makes a contact, and it outlives the submission", async () => {
		const object = "r10-contacts";
		const canceled = await submit(
			object,
			{
				envelope: {
					mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "600" } },
					rcptTo: [{ email: "carl@example.com", parameters: null }],
				},
			},
			{ to: ["carl@example.com"] },
		);
		await jmap(object, [
			[
				"EmailSubmission/set",
				{ accountId: "alex", update: { [canceled]: { undoStatus: "canceled" } } },
				"c",
			],
		]);
		const sent = await submit(object, {}, { to: ["Dana@Example.com"] });
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(isContact(store, "carl@example.com")).toBe(false);
			expect(isContact(store, "dana@example.com")).toBe(false);
			await runSend(deps(store), sent);
			expect(isContact(store, "DANA@example.com")).toBe(true);
			store.run("DELETE FROM outbox");
			store.run("DELETE FROM recipient_status");
			expect(isContact(store, "dana@example.com")).toBe(true);
		});
	});

	it("the backfill covers accepted submissions only", async () => {
		await runInDurableObject(namedStub(env, "r10-backfill"), async (instance, state) => {
			const sql = state.storage.sql;
			for (const [id, st, rcpt] of [
				["s1", "accepted", "Eve@example.com"],
				["s2", "canceled", "fred@example.com"],
			] as const) {
				sql.exec(
					`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
					VALUES (?, 'e', 'i', 'b', '{}', 't', 1, ?, 1)`,
					id,
					st,
				);
				sql.exec(
					"INSERT INTO recipient_status (submission_id, rcpt, state, updated_at) VALUES (?, ?, 'queued', 5)",
					id,
					rcpt,
				);
			}
			sql.exec("DELETE FROM correspondent");
			sql.exec("DELETE FROM meta WHERE key = 'correspondents_backfilled'");
			(instance as unknown as { bootstrap(): void }).bootstrap();
			expect(sql.exec("SELECT address, first_at FROM correspondent").toArray()).toEqual([
				{ address: "eve@example.com", first_at: 5 },
			]);
		});
	});
});

describe("Codex P2: Junk at job time", () => {
	it("an alert for a message moved to Junk isn't sent", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
		])) as CryptoKeyPair;
		const pkcs8 = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = { key: btoa(String.fromCharCode(...pkcs8)), keyId: "K", teamId: "T" };
		const d = await jmap("alex", [
			[
				"PushDevice/set",
				{
					accountId: "alex",
					create: {
						p: {
							deviceToken: "cd".repeat(32),
							bundleId: "net.alexmiller.courier",
							alertLevel: "all",
						},
					},
				},
				"p",
			],
		]);
		expect(Object.keys(pick(d, "p").created as Args)).toEqual(["p"]);
		const b = await setup("alex");
		const id = await deliver("news@late.example");
		let calls = 0;
		const fetcher = (async () => {
			calls++;
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await inAlex((store) => runAlert(store, cfg, { emailId: id, kind: "other" }, fetcher));
		expect(calls).toBe(1);
		await update(id, { mailboxIds: { [b.junk]: true } });
		expect(
			await inAlex((store) => runAlert(store, cfg, { emailId: id, kind: "other" }, fetcher)),
		).toEqual({ sent: 0, removed: 0, failed: 0 });
		expect(calls).toBe(1);
	});

	it("an invitation moved to Junk isn't applied", async () => {
		const b = await setup("alex");
		const ics = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//test//EN",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:r10-junk@invite.example",
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20261210T100000Z",
			"DTEND:20261210T110000Z",
			"ORGANIZER:mailto:org@invite.example",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
			"SUMMARY:Junk invite",
			"END:VEVENT",
			"END:VCALENDAR",
		].join("\r\n");
		const id = await deliver(
			"org@invite.example",
			["Content-Type: text/calendar; method=REQUEST; charset=utf-8"],
			ics,
		);
		await update(id, { mailboxIds: { [b.junk]: true } });
		const detail = await inAlex((store) =>
			runImipIn(
				{ store, bucket: env.BLOBS, accountId: "alex", addresses: ["alex@household.test"] },
				id,
			),
		);
		expect(detail).toBe("junk");
	});
});

describe("Codex P2: a message with two raw From fields", () => {
	it("can't be submitted", async () => {
		const object = "r10-twofrom-send";
		const { identityId, drafts } = await setup(object);
		const raw = enc(
			"From: alex@household.test\r\nFrom: alex@household.test\r\nTo: ann@example.com\r\nSubject: Two\r\n\r\nHi\r\n",
		);
		const blobId = await writeBlob(env.BLOBS, raw);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
		const r = await jmap(object, [
			[
				"Email/import",
				{
					accountId: "alex",
					emails: { m: { blobId, mailboxIds: { [drafts]: true }, keywords: { $draft: true } } },
				},
				"i",
			],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#m" } } },
				"s",
			],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).a).toMatchObject({
			type: "invalidEmail",
			properties: ["from"],
		});
	});
});

// A scripted SMTP relay (as in smtp.test.ts).
function relay(on: (line: string) => string | null = () => null) {
	let data = "";
	const make = (tls: boolean): SmtpSocket => {
		let ctl!: ReadableStreamDefaultController<Uint8Array>;
		let closed = false;
		const readable = new ReadableStream<Uint8Array>({
			start: (c) => {
				ctl = c;
			},
		});
		const send = (s: string) => {
			if (!closed) ctl.enqueue(enc(s));
		};
		let inData = false;
		let buf = "";
		const writable = new WritableStream<Uint8Array>({
			write: async (chunk) => {
				buf += dec(chunk);
				for (;;) {
					if (inData) {
						const end = buf.indexOf("\r\n.\r\n");
						if (end < 0) return;
						data = buf.slice(0, end + 2);
						buf = buf.slice(end + 5);
						inData = false;
						send("250 2.0.0 OK\r\n");
						continue;
					}
					const i = buf.indexOf("\r\n");
					if (i < 0) return;
					const line = buf.slice(0, i);
					buf = buf.slice(i + 2);
					const custom = on(line);
					if (custom) send(`${custom}\r\n`);
					else if (line.startsWith("EHLO"))
						send(tls ? "250-relay\r\n250 AUTH PLAIN\r\n" : "250-relay\r\n250 STARTTLS\r\n");
					else if (line === "STARTTLS") send("220 go\r\n");
					else if (line.startsWith("AUTH")) send("235 ok\r\n");
					else if (line === "DATA") {
						inData = true;
						send("354 go\r\n");
					} else send("250 OK\r\n");
				}
			},
		});
		if (!tls) send("220 relay ESMTP\r\n");
		return {
			readable,
			writable,
			close: async () => {
				if (!closed) ctl.close();
				closed = true;
			},
			startTls: () => make(true),
		};
	};
	return { connect: () => make(false), data: () => data };
}

const SECRET = JSON.stringify({
	host: "smtp.gmail.com",
	port: 587,
	username: "alex@second.test",
	password: "pw",
});

async function queueRaw(store: Store, raw: string, rcpt: string[], from = "alex@second.test") {
	const blobId = await writeBlob(env.BLOBS, enc(raw));
	const id = newId("s");
	store.run(
		`INSERT INTO outbox (id, email_id, identity_id, envelope, blob_id, state, created_at, send_at, thread_id)
		 VALUES (?, 'e-none', 'i-none', ?, ?, 'queued', ?, ?, 't-none')`,
		id,
		JSON.stringify({
			mailFrom: { email: from, parameters: null },
			rcptTo: rcpt.map((email) => ({ email, parameters: null })),
		}),
		blobId,
		Date.now(),
		Date.now(),
	);
	return id;
}

const RAW = [
	"From: Alex <alex@second.test>",
	"To: ann@example.com",
	"Cc: cy@example.com",
	"Subject: Hello",
	"Message-ID: <r10-raw@second.test>",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Hi.",
	"",
].join("\r\n");

const smtpDeps = (store: Store, connect: SmtpDeps["connect"]): SendDeps => ({
	...deps(store),
	email: {
		send: () => {
			throw new Error("not for a routed address");
		},
	} as unknown as SendEmail,
	smtp: {
		connect,
		secret: (n) => (n === "SMTP_SECONDARY" ? SECRET : undefined),
		routes: { "alex@second.test": "SMTP_SECONDARY" },
		ehlo: "mail.test",
	},
});

describe("Codex P2: SMTP refusals and envelopes", () => {
	it("classifies a refusal by its reply codes, not its text", async () => {
		await runInDurableObject(namedStub(env, "r10-smtp-codes"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const refused = await queueRaw(store, RAW, ["daily@example.org"]);
			const unknownUser = relay((l) =>
				l.startsWith("RCPT") ? "550 5.1.1 <daily@example.org>: no such user" : null,
			);
			expect(await runSend(smtpDeps(store, unknownUser.connect), refused)).toBe(true);
			expect(store.one("SELECT state FROM outbox WHERE id = ?", refused)).toEqual({
				state: "failed",
			});
			const busy = await queueRaw(store, RAW, ["ann@example.com"]);
			const full = relay((l) => (l.startsWith("RCPT") ? "452 4.5.3 Too many recipients" : null));
			expect(await runSend(smtpDeps(store, full.connect), busy)).toBeTypeOf("number");
			expect(store.one("SELECT state FROM outbox WHERE id = ?", busy)).toEqual({ state: "queued" });
		});
	});

	it("a Bcc-only explicit envelope sends no To or Cc", async () => {
		await runInDurableObject(namedStub(env, "r10-smtp-bcc"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const id = await queueRaw(store, RAW, ["hidden@example.com"]);
			const r = relay();
			expect(await runSend(smtpDeps(store, r.connect), id)).toBe(true);
			expect(r.data()).not.toMatch(/^(To|Cc):/im);
			expect(r.data()).not.toContain("ann@example.com");
			const both = await queueRaw(store, RAW, ["ann@example.com", "hidden@example.com"]);
			const r2 = relay();
			await runSend(smtpDeps(store, r2.connect), both);
			expect(r2.data()).toMatch(/^To: <?ann@example\.com/im);
			expect(r2.data()).not.toMatch(/^Cc:/im);
		});
	});
});

describe("agy P2-4: failures before the transport", () => {
	it("a definite local failure fails the send; an unreadable snapshot is requeued", async () => {
		await runInDurableObject(namedStub(env, "r10-pretransport"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const noFrom = await queueRaw(store, "To: ann@example.com\r\nSubject: x\r\n\r\nHi\r\n", [
				"ann@example.com",
			]);
			const svc = service();
			expect(await runSend(deps(store, svc.email), noFrom)).toBe(true);
			expect(svc.sent).toHaveLength(0);
			expect(store.one("SELECT state FROM outbox WHERE id = ?", noFrom)).toEqual({
				state: "failed",
			});

			const flaky = await queueRaw(store, RAW, ["ann@example.com"]);
			const down = {
				get: async () => {
					throw new Error("R2 down");
				},
			} as unknown as R2Bucket;
			const at = await runSend({ ...deps(store), bucket: down }, flaky);
			expect(at).toBeTypeOf("number");
			expect(store.one("SELECT state FROM outbox WHERE id = ?", flaky)).toEqual({
				state: "queued",
			});
			for (let i = 1; i < MAX_REQUEUES; i++) await runSend({ ...deps(store), bucket: down }, flaky);
			expect(await runSend({ ...deps(store), bucket: down }, flaky)).toBe(true);
			expect(store.one("SELECT state FROM outbox WHERE id = ?", flaky)).toEqual({
				state: "failed",
			});
			expect(
				store.one<{ n: number }>(
					"SELECT COUNT(*) AS n FROM send_attempt WHERE submission_id = ? AND result = 'requeued'",
					flaky,
				)?.n,
			).toBe(MAX_REQUEUES);
		});
	});
});

describe("agy P2-5: bare CR", () => {
	it("is a line end in dotStuff", () => {
		expect(dec(dotStuff(enc("a\r.b\rc\r\n.d\n")))).toBe("a\r\n..b\r\nc\r\n..d\r\n.\r\n");
		expect(dec(dotStuff(enc("x\r")))).toBe("x\r\n.\r\n");
	});
});

describe("Codex P2 / agy P2-8: orphan blobs", () => {
	it("Email/import copies no part blob for an entry it refuses", async () => {
		const object = "r10-import-orphan";
		const { inbox } = await setup(object);
		const inner = "From: x@inner.example\r\nSubject: Inner\r\n\r\nInner body\r\n";
		const outer = enc(
			[
				"From: y@outer.example",
				"Subject: Outer",
				'Content-Type: multipart/mixed; boundary="o"',
				"",
				"--o",
				"Content-Type: text/plain",
				"",
				"See attached.",
				"--o",
				"Content-Type: message/rfc822",
				"Content-Disposition: attachment; filename=inner.eml",
				"",
				inner,
				"--o--",
				"",
			].join("\r\n"),
		);
		const blobId = await writeBlob(env.BLOBS, outer);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", outer.length);
		const r1 = await jmap(object, [
			[
				"Email/import",
				{ accountId: "alex", emails: { o: { blobId, mailboxIds: { [inbox]: true } } } },
				"i",
			],
		]);
		expect(Object.keys(pick(r1, "i").created as Args)).toEqual(["o"]);
		const partId = parseEmail(outer).parts.find((p) => p.type === "message/rfc822")?.partId;
		const partBlob = `${blobId}_${partId}`;
		const copy = await blobIdFor((await readBlob(env.BLOBS, partBlob)) as Uint8Array);
		const r2 = await jmap(
			object,
			[
				[
					"Email/import",
					{ accountId: "alex", emails: { p: { blobId: partBlob, mailboxIds: { nope: true } } } },
					"i",
				],
			],
			AGENT,
		);
		expect((pick(r2, "i").notCreated as Record<string, Args>).p?.type).toBe("invalidProperties");
		// Review round 11 (agy P2-8d): the entry is checked before the part is copied.
		expect(await env.BLOBS.head(`blob/${copy.slice(1)}`)).toBeNull();
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(store.one("SELECT 1 AS x FROM gc_candidate WHERE blob_id = ?", copy)).toBeFalsy();
			// agy P3-6: an Email/import refusal is audited as a failure.
			const audit = store.one<{ error: string | null }>(
				"SELECT error FROM x_audit WHERE methods LIKE '%Email/import%' ORDER BY at DESC, rowid DESC LIMIT 1",
			);
			expect(audit?.error).toMatch(/Email\/import notCreated p: invalidProperties/);
		});
	});
});

describe("Codex P2: GC keeps the message an outbox part id names", () => {
	it("counts a submission snapshot of a part as a reference to its message", async () => {
		await runInDurableObject(namedStub(env, "r10-gc-parts"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const base = `b${"1".repeat(64)}`;
			expect(referenced(store, base)).toBe(false);
			store.run(
				`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
				VALUES ('s-part', 'e', 'i', ?, '{}', 't', 1, 'queued', 1)`,
				`${base}_3`,
			);
			expect(referenced(store, base)).toBe(true);
		});
	});
});

describe("Codex P3 / agy P3-4: the default envelope", () => {
	it("refuses a header address that can't be an SMTP path", async () => {
		const object = "r10-envelope";
		const { identityId, drafts } = await setup(object);
		const raw = enc(
			'From: alex@household.test\r\nTo: "Ann" <ann smith@example.com>\r\nSubject: x\r\n\r\nHi\r\n',
		);
		const blobId = await writeBlob(env.BLOBS, raw);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
		const r = await jmap(object, [
			[
				"Email/import",
				{ accountId: "alex", emails: { m: { blobId, mailboxIds: { [drafts]: true } } } },
				"i",
			],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#m" } } },
				"s",
			],
		]);
		const err = (pick(r, "s").notCreated as Record<string, Args>).a;
		expect(err?.type).toBe("invalidRecipients");
	});
});

// MCP harness (as in round9-sending.test.ts).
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
			client_name: "Round 10 Agent",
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
		code_challenge: b64url(await crypto.subtle.digest("SHA-256", enc(verifier))),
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

async function tool(token: string, name: string, args: unknown): Promise<Args> {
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

describe("MCP send_email and mark_spam", () => {
	it("Codex P1-8: a derived key claims the previous day's key with the submission", async () => {
		const token = await agentToken();
		const out = await tool(token, "send_email", {
			to: [{ email: "bob@example.com" }],
			subject: "Midnight",
			text: "Hi",
			sendAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
		const id = (out.submission as { id: string }).id;
		const keys = await inAlex((store) =>
			store.all<{ key: string }>("SELECT key FROM idempotency WHERE submission_id = ?", id),
		);
		const day = Math.floor(Date.now() / 86_400_000);
		expect(keys.map((k) => /:(\d+)$/.exec(k.key)?.[1]).sort()).toEqual([
			String(day - 1),
			String(day),
		]);
	});

	it("Codex P2: a local refusal after the lookups is audited", async () => {
		const token = await agentToken();
		await expect(
			tool(token, "send_email", {
				from: "nobody@example.com",
				to: [{ email: "bob@example.com" }],
				subject: "Who",
				text: "Hi",
			}),
		).rejects.toThrow(/No identity/);
		const audit = await inAlex((store) =>
			store.one<{ error: string | null }>(
				"SELECT error FROM x_audit WHERE tool = 'send_email' ORDER BY at DESC, rowid DESC LIMIT 1",
			),
		);
		expect(audit?.error).toMatch(/No identity for nobody@example.com/);
	});

	it("mark_spam reports the moves and the confirmed rules", async () => {
		const token = await agentToken();
		const ids = [
			await deliver("one@mcpblock.example"),
			await deliver(["a@mcp2.example", "b@mcp2.example"]),
		];
		const out = await tool(token, "mark_spam", { emailIds: ids, spam: true, block: "sender" });
		expect(out).toMatchObject({
			updated: expect.arrayContaining(ids),
			errors: null,
			rules: ["one@mcpblock.example"],
			ruleErrors: null,
		});
		expect((out.skipped as Args[]).map((s) => s.emailId)).toEqual([ids[1]]);
	});
});

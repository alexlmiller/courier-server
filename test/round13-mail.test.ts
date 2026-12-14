// Review round 13, mail: parse versions sending trusts, part ids of legacy part-blob emails,
// submission reads, located multipart/related, Email/get budgets, iMIP reparse and date filters.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { blobKey, readBlob, writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { runImipIn } from "../src/dav/imip";
import {
	emailGet,
	ensureDefaultMailboxes,
	insertEmail,
	knownBlob,
	type MailContext,
	mailboxByRole,
	utf8Length,
} from "../src/jmap/mail";
import { MethodError } from "../src/jmap/protocol";
import { needsFullParse, type SubmissionContext, submissionSet } from "../src/jmap/submission";
import { PARSE_VERSION, type ParsedEmail, parseEmail } from "../src/mailcore";

type Responses = [string, Record<string, unknown>, string][];
type Args = Record<string, unknown>;
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/tracking",
];

async function jmap(object: string, methodCalls: unknown[]) {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, {
		kind: "owner",
	} as never);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Args {
	const hit = r.find(([n, , c]) => c === id && n !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

function errorOf(r: Responses, id: string): string | undefined {
	return r.find(([n, , c]) => c === id && n === "error")?.[1].type as string | undefined;
}

async function identityOf(object: string): Promise<string> {
	const r = await jmap(object, [["Identity/get", { accountId: "alex" }, "i"]]);
	const list = pick(r, "i").list as { id: string; email: string }[];
	return list.find((i) => i.email === "alex@household.test")?.id as string;
}

const enc = (s: string) => new TextEncoder().encode(s);

function inAccount<T>(name: string, fn: (store: Store, ctx: MailContext) => Promise<T> | T) {
	return runInDurableObject(namedStub(env, name), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		store.tx(() => ensureDefaultMailboxes(store));
		return fn(store, { store, bucket: env.BLOBS, domain: "household.test" });
	});
}

function insert(
	store: Store,
	blobId: string,
	parsed: ParsedEmail,
	role = "inbox",
	kw: string[] = [],
) {
	const box = mailboxByRole(store, role) as string;
	return store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: null,
			parsed,
			receivedAt: Date.now(),
			mailboxIds: [box],
			keywords: kw,
		}),
	);
}

async function addEmail(store: Store, raw: Uint8Array, parsed = parseEmail(raw), role = "inbox") {
	const blobId = await writeBlob(env.BLOBS, raw);
	return { id: insert(store, blobId, parsed, role, role === "drafts" ? ["$draft"] : []), blobId };
}

const SIGNED = enc(
	[
		"From: Alex <alex@household.test>",
		"To: ann@example.com",
		"Subject: Signed",
		'Content-Type: multipart/signed; protocol="application/pgp-signature"; boundary="s"',
		"",
		"--s",
		"Content-Type: text/plain",
		"",
		"terms attached",
		"--s",
		"Content-Type: application/pgp-signature",
		"",
		"SIG",
		"--s--",
		"",
	].join("\r\n"),
);

const PLAIN = (n: string) =>
	enc(`From: Alex <alex@household.test>\r\nTo: ann@example.com\r\nSubject: ${n}\r\n\r\n${n}\r\n`);

/** The flags the base release's mailcore wrote: no parseVersion, no fromAddresses. */
function baseParse(raw: Uint8Array, flags: Partial<ParsedEmail> = {}): ParsedEmail {
	const p = { ...parseEmail(raw), ...flags } as Record<string, unknown>;
	delete p.parseVersion;
	delete p.fromAddresses;
	return p as unknown as ParsedEmail;
}

describe("Codex P1-4: sending trusts rebuildable only at the current parse version", () => {
	it("needs a full parse for any other version", () => {
		const current = parseEmail(PLAIN("x"));
		expect(current.parseVersion).toBe(PARSE_VERSION);
		expect(needsFullParse(current)).toBe(false);
		expect(needsFullParse({ ...current, parseVersion: PARSE_VERSION - 1 })).toBe(true);
		expect(needsFullParse(baseParse(PLAIN("x")))).toBe(true);
	});

	it("refuses a signed draft the base release called rebuildable, and keeps the draft", async () => {
		const object = "r13-base-signed";
		const identityId = await identityOf(object);
		const emailId = await inAccount(object, async (store) => {
			// Exactly what the base mailcore stored for multipart/signed.
			const parsed = baseParse(SIGNED, { truncated: false, rebuildable: true });
			expect(parsed.fromCount).toBe(1);
			return (await addEmail(store, SIGNED, parsed, "drafts")).id;
		});
		const r = await jmap(object, [
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: { s: { identityId, emailId } },
					onSuccessDestroyEmail: ["#s"],
				},
				"s",
			],
			["Email/get", { accountId: "alex", ids: [emailId], properties: ["id"] }, "g"],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).s?.type).toBe("invalidEmail");
		expect(pick(r, "g").notFound).toEqual([]);
	});

	it("refuses HTML that finds a related part by Content-Location", async () => {
		const located = enc(
			[
				"From: Alex <alex@household.test>",
				"To: ann@example.com",
				"Subject: Logo",
				"Content-Type: multipart/related; boundary=r",
				"",
				"--r",
				"Content-Type: text/html",
				"",
				'<img src="logo.png">',
				"--r",
				"Content-Type: image/png",
				"Content-Location: logo.png",
				"",
				"PNG",
				"--r--",
				"",
			].join("\r\n"),
		);
		expect(parseEmail(located).rebuildable).toBe(false);
		const object = "r13-located";
		const identityId = await identityOf(object);
		const emailId = await inAccount(
			object,
			async (store) => (await addEmail(store, located, parseEmail(located), "drafts")).id,
		);
		const r = await jmap(object, [
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: { s: { identityId, emailId } },
					onSuccessDestroyEmail: ["#s"],
				},
				"s",
			],
			["Email/get", { accountId: "alex", ids: [emailId], properties: ["id"] }, "g"],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).s?.type).toBe("invalidEmail");
		expect(pick(r, "g").notFound).toEqual([]);
	});
});

const INNER = [
	"From: in@example.com",
	"Subject: inner",
	'Content-Type: multipart/alternative; boundary="i"',
	"",
	"--i",
	"Content-Type: text/plain",
	"",
	"inner text",
	"--i",
	"Content-Type: text/html",
	"",
	"<p>inner</p>",
	"--i--",
	"",
].join("\r\n");

/** An outer message whose part 2 holds INNER as `type`, followed by a sibling part. */
function outerWith(type: string): Uint8Array {
	return enc(
		[
			"From: out@example.com",
			'Content-Type: multipart/mixed; boundary="o"',
			"",
			"--o",
			"Content-Type: text/plain",
			"",
			"see attached",
			"--o",
			`Content-Type: ${type}`,
			"",
			INNER,
			"--o",
			"Content-Type: text/plain",
			"",
			"sibling secret",
			"--o--",
			"",
		].join("\r\n"),
	);
}

describe("Codex P1-5: part ids of an email stored as a part of another message", () => {
	it("advertises and accepts no outer sibling for an .eml attached as octet-stream", async () => {
		await inAccount("r13-octet-eml", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, outerWith("application/octet-stream"));
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			const id = insert(store, `${base}_2`, parseEmail(bytes));
			// The outer parser gives part 2 no descendants: _3 is the sibling.
			expect(
				new TextDecoder().decode((await readBlob(env.BLOBS, `${base}_3`)) as Uint8Array),
			).toContain("sibling secret");
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["textBody", "htmlBody", "bodyStructure"],
				bodyProperties: ["partId", "blobId", "type"],
			});
			const got = (r.list as Args[])[0] as Args;
			const text = got.textBody as { blobId: string | null; type: string }[];
			expect(text.length).toBeGreaterThan(0);
			// Its parts are named within its own bytes (round 14), never as an outer part.
			for (const p of [...text, ...(got.htmlBody as { blobId: string | null }[])])
				expect(p.blobId).toMatch(new RegExp(`^${base}_2_\\d+$`));
			for (const n of [3, 4, 5])
				expect(await knownBlob(store, env.BLOBS, `${base}_${n}`)).toBe(false);
			// The email's own blob is still known.
			expect(await knownBlob(store, env.BLOBS, `${base}_2`)).toBe(true);
		});
	});

	it("still names the parts of a real nested message/rfc822", async () => {
		await inAccount("r13-rfc822-eml", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, outerWith("message/rfc822"));
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			const id = insert(store, `${base}_2`, parseEmail(bytes));
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["textBody"],
				bodyProperties: ["blobId", "type"],
			});
			const text = ((r.list as Args[])[0] as Args).textBody as { blobId: string; type: string }[];
			const blobId = text.find((p) => p.type === "text/plain")?.blobId as string;
			expect(blobId).toBe(`${base}_4`);
			expect(await knownBlob(store, env.BLOBS, blobId)).toBe(true);
			expect(new TextDecoder().decode((await readBlob(env.BLOBS, blobId)) as Uint8Array)).toContain(
				"inner text",
			);
			// _6 is the outer sibling after the nested message.
			expect(await knownBlob(store, env.BLOBS, `${base}_6`)).toBe(false);
		});
	});

	it("accepts every part of a nested message whose stored parse the budget cut (Codex P2 mail.ts:2286)", async () => {
		const name = "n".repeat(900);
		const attachments = Array.from(
			{ length: 400 },
			(_, i) =>
				`--i\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="${name}${i}"\r\n\r\nx${i}\r\n`,
		).join("");
		const inner = `From: in@example.com\r\nContent-Type: multipart/mixed; boundary="i"\r\n\r\n--i\r\nContent-Type: text/plain\r\n\r\nhi\r\n${attachments}--i--\r\n`;
		const outer = enc(
			`From: o@example.com\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: text/plain\r\n\r\nsee\r\n--o\r\nContent-Type: message/rfc822\r\n\r\n${inner}--o--\r\n`,
		);
		await inAccount("r13-wide-nested", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, outer);
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			const stored = parseEmail(bytes);
			expect(stored.truncated).toBe(true);
			const full = parseEmail(bytes, 0, 0);
			const last = Math.max(...full.parts.map((p) => p.partId));
			expect(stored.parts.some((p) => p.partId === last)).toBe(false);
			const id = insert(store, `${base}_2`, stored);
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["attachments"],
				bodyProperties: ["partId", "blobId"],
			});
			const list = ((r.list as Args[])[0] as Args).attachments as {
				partId: string;
				blobId: string;
			}[];
			expect(list).toHaveLength(400);
			const lastBlob = list.find((p) => p.partId === String(last))?.blobId as string;
			expect(lastBlob).toBe(`${base}_${2 + 1 + last}`);
			expect(await knownBlob(store, env.BLOBS, lastBlob)).toBe(true);
		});
	});
});

/** A bucket over env.BLOBS: counts reads, can fail them, and can report other sizes. */
function bucketWith(opts: { fail?: boolean; sizes?: Record<string, number> }) {
	const calls = { get: 0 };
	const bucket = {
		get: async (key: string) => {
			calls.get++;
			if (opts.fail) throw new Error("R2 unavailable");
			return env.BLOBS.get(key);
		},
		head: async (key: string) => {
			if (opts.fail) throw new Error("R2 unavailable");
			const h = await env.BLOBS.head(key);
			const size = opts.sizes?.[key];
			return h && size !== undefined ? { ...h, size } : h;
		},
	} as unknown as R2Bucket;
	return { bucket, calls };
}

function submissionCtx(store: Store, bucket: R2Bucket): SubmissionContext {
	return {
		store,
		bucket,
		domain: "household.test",
		allowedSenders: ["alex@household.test"],
		sendEnabled: true,
		scheduled: () => {},
	};
}

describe("Codex P2: EmailSubmission/set reads (submission.ts:600, :613, :624)", () => {
	it("repeats an acknowledged legacy draft's key without reading R2", async () => {
		const object = "r13-repeat-outage";
		const identityId = await identityOf(object);
		await inAccount(object, async (store) => {
			const { id: emailId } = await addEmail(store, PLAIN("k"), baseParse(PLAIN("k")), "drafts");
			const create = { s: { identityId, emailId, idempotencyKey: "k-1" } };
			const first = await submissionSet(submissionCtx(store, env.BLOBS), { create });
			const created = (first.response.created as Record<string, Args>).s;
			expect(created?.id).toBeTruthy();
			const { bucket, calls } = bucketWith({ fail: true });
			const again = await submissionSet(submissionCtx(store, bucket), { create });
			expect((again.response.created as Record<string, Args>).s?.id).toBe(created?.id);
			expect(calls.get).toBe(0);
			// An alias in the ledger is a repeat too.
			const alias = await submissionSet(submissionCtx(store, bucket), {
				create: { a: { identityId, emailId, idempotencyKey: "k-2", idempotencyAliases: ["k-1"] } },
			});
			expect((alias.response.created as Record<string, Args>).a?.id).toBe(created?.id);
		});
	});

	it("charges a part blob's whole message once, and reads it once", async () => {
		const object = "r13-physical";
		const identityId = await identityOf(object);
		await inAccount(object, async (store) => {
			const two = (n: string) =>
				enc(
					`From: o@example.com\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: message/rfc822\r\n\r\nFrom: Alex <alex@household.test>\r\nTo: ann@example.com\r\nSubject: ${n}1\r\n\r\nx\r\n--o\r\nContent-Type: message/rfc822\r\n\r\nFrom: Alex <alex@household.test>\r\nTo: ann@example.com\r\nSubject: ${n}2\r\n\r\ny\r\n--o--\r\n`,
				);
			const a = await writeBlob(env.BLOBS, two("a"));
			const b = await writeBlob(env.BLOBS, two("b"));
			const drafts: string[] = [];
			for (const blob of [`${a}_1`, `${a}_3`, `${b}_1`]) {
				const bytes = (await readBlob(env.BLOBS, blob)) as Uint8Array;
				expect(bytes.length).toBeLessThan(200);
				drafts.push(insert(store, blob, baseParse(bytes), "drafts", ["$draft"]));
			}
			const sizes = {
				[blobKey(a) as string]: 20_000_000,
				[blobKey(b) as string]: 20_000_000,
			};
			// Two emails of one message: one read, charged once.
			const one = bucketWith({ sizes });
			const shared = await submissionSet(submissionCtx(store, one.bucket), {
				create: {
					x: { identityId, emailId: drafts[0] },
					y: { identityId, emailId: drafts[1] },
				},
			});
			expect(Object.keys(shared.response.created as Args).sort()).toEqual(["x", "y"]);
			expect(one.calls.get).toBe(1);
			// A second message: its physical size counts, not the 66-byte email's.
			const two2 = bucketWith({ sizes });
			const err = await submissionSet(submissionCtx(store, two2.bucket), {
				create: {
					x: { identityId, emailId: drafts[0] },
					z: { identityId, emailId: drafts[2] },
				},
			}).catch((e: unknown) => e);
			expect((err as MethodError).type).toBe("requestTooLarge");
		});
	});
});

describe("Codex P2: Email/get budgets (mail.ts:1468, :1311, :2353)", () => {
	it("answers subject on a cut parse without scanning a huge header block", async () => {
		await inAccount("r13-subject-flood", async (store, ctx) => {
			const raw = enc(
				`From: a@example.com\r\nSubject: Flood\r\n${"X-H: v\r\n".repeat(10_001)}\r\nbody\r\n`,
			);
			const { id } = await addEmail(store, raw, { ...parseEmail(raw), truncated: true });
			const r = await emailGet(ctx, { ids: [id], properties: ["subject"] });
			expect((r.list as Args[])[0]?.subject).toBe("Flood");
			await expect(emailGet(ctx, { ids: [id], properties: ["headers"] })).rejects.toThrow(
				MethodError,
			);
		});
	});

	it("counts parse budgets in UTF-8 bytes", () => {
		expect(utf8Length("abc")).toBe(3);
		expect(utf8Length("é")).toBe(2);
		expect(utf8Length("€")).toBe(3);
		expect(utf8Length("😀")).toBe(4);
		expect(utf8Length("\ud800x")).toBe(4);
		const s = "日本語".repeat(10);
		expect(utf8Length(s)).toBe(new TextEncoder().encode(s).length);
	});
});

describe("Codex P2 dav/imip.ts:199: a base-format invitation is parsed again", () => {
	it("authenticates from a fresh parse when the stored one lacks fromAddresses", async () => {
		const ORG = "org@example.org";
		const ics = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:r13-base-imip",
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20261210T170000Z",
			"DTEND:20261210T180000Z",
			"SUMMARY:Base",
			"SEQUENCE:0",
			`ORGANIZER:mailto:${ORG}`,
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const raw = enc(
			[
				"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=example.org",
				`From: Org <${ORG}>`,
				"To: alex@household.test",
				"Subject: Invitation",
				"Content-Type: text/calendar; method=REQUEST; charset=UTF-8",
				"",
				ics,
			].join("\r\n"),
		);
		await inAccount("r13-base-imip", async (store) => {
			// The base parse: fromCount present, but no fromAddresses and a cut parse.
			const { id } = await addEmail(store, raw, baseParse(raw, { truncated: true }));
			const out = await runImipIn(
				{ store, bucket: env.BLOBS, accountId: "alex", addresses: ["alex@household.test"] },
				id,
			);
			expect(out).not.toBe("unauthenticated");
			const rows = store.all<{ state: string }>(
				"SELECT state FROM itip_message WHERE direction = 'in'",
			);
			expect(rows.map((x) => x.state)).toEqual(["applied"]);
		});
	});
});

describe("Codex P3 tracking.ts:266: date filters name a real day", () => {
	it("refuses Feb 30 in TrackingEvent/query and Email/query", async () => {
		const object = "r13-dates";
		const r = await jmap(object, [
			[
				"TrackingEvent/query",
				{ accountId: "alex", filter: { after: "2026-02-30T00:00:00Z" } },
				"t",
			],
			[
				"TrackingEvent/query",
				{ accountId: "alex", filter: { after: "2026-02-28T00:00:00Z" } },
				"ok",
			],
			["Email/query", { accountId: "alex", filter: { after: "2026-02-30T00:00:00Z" } }, "e"],
		]);
		expect(errorOf(r, "t")).toBe("invalidArguments");
		expect(pick(r, "ok").ids).toEqual([]);
		expect(errorOf(r, "e")).toBe("invalidArguments");
	});
});

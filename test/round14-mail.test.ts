// Review round 14, mail: parent reads charged once before any read, submission checks cached by
// blob, part ids of nested and octet-stream emails, Content-Location bases, UTCDate.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { blobKey, readBlob, writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	emailGet,
	emailImport,
	emailParse,
	emailSet,
	ensureDefaultMailboxes,
	insertEmail,
	knownBlob,
	type MailContext,
	mailboxByRole,
	utcDateMs,
} from "../src/jmap/mail";
import type { MethodError } from "../src/jmap/protocol";
import { type SubmissionContext, submissionSet } from "../src/jmap/submission";
import { type ParsedEmail, parseEmail } from "../src/mailcore";

type Args = Record<string, unknown>;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | null) => new TextDecoder().decode(b ?? new Uint8Array());

function inAccount<T>(name: string, fn: (store: Store, ctx: MailContext) => Promise<T> | T) {
	return runInDurableObject(namedStub(env, name), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		store.tx(() => ensureDefaultMailboxes(store));
		return fn(store, { store, bucket: env.BLOBS, domain: "household.test" });
	});
}

function insert(store: Store, blobId: string, parsed: ParsedEmail, role = "inbox") {
	const box = mailboxByRole(store, role) as string;
	return store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: null,
			parsed,
			receivedAt: Date.now(),
			mailboxIds: [box],
			keywords: role === "drafts" ? ["$draft"] : [],
		}),
	);
}

/** A bucket over env.BLOBS that counts reads and can report other sizes. */
function bucketWith(sizes: Record<string, number> = {}) {
	const calls = { get: 0, head: 0 };
	const bucket = {
		get: async (key: string) => {
			calls.get++;
			return env.BLOBS.get(key);
		},
		head: async (key: string) => {
			calls.head++;
			const h = await env.BLOBS.head(key);
			const size = sizes[key];
			return h && size !== undefined ? { ...h, size } : h;
		},
		put: (key: string, value: Uint8Array) => env.BLOBS.put(key, value),
	} as unknown as R2Bucket;
	return { bucket, calls };
}

/** The flags the base release's mailcore wrote, so sending parses the message again. */
function baseParse(raw: Uint8Array): ParsedEmail {
	const p = { ...parseEmail(raw) } as Record<string, unknown>;
	delete p.parseVersion;
	delete p.fromAddresses;
	return p as unknown as ParsedEmail;
}

async function identityOf(object: string): Promise<string> {
	const r = await namedStub(env, object).jmap(
		{
			using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:submission"],
			methodCalls: [["Identity/get", { accountId: "alex" }, "i"]],
		},
		{ kind: "owner" } as never,
	);
	const list = (JSON.parse(r.body).methodResponses[0][1].list ?? []) as {
		id: string;
		email: string;
	}[];
	return list.find((i) => i.email === "alex@household.test")?.id as string;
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

/** A message whose part 1 and part 3 are drafts from Alex (part ids 1 and 3). */
const twoDrafts = (n: string) =>
	enc(
		`From: o@example.com\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: message/rfc822\r\n\r\nFrom: Alex <alex@household.test>\r\nTo: ann@example.com\r\nSubject: ${n}1\r\n\r\nx\r\n--o\r\nContent-Type: message/rfc822\r\n\r\nFrom: Alex <alex@household.test>\r\nTo: ann@example.com\r\nSubject: ${n}2\r\n\r\ny\r\n--o--\r\n`,
	);

describe("Codex P2 submission.ts:650, :667: submission reads", () => {
	it("charges and reads each parent once in create order A, B, A", async () => {
		const object = "r14-aba";
		const identityId = await identityOf(object);
		await inAccount(object, async (store) => {
			const a = await writeBlob(env.BLOBS, twoDrafts("a"));
			const b = await writeBlob(env.BLOBS, twoDrafts("b"));
			const drafts: string[] = [];
			for (const blob of [`${a}_1`, `${b}_1`, `${a}_3`]) {
				const bytes = (await readBlob(env.BLOBS, blob)) as Uint8Array;
				drafts.push(insert(store, blob, baseParse(bytes), "drafts"));
			}
			const { bucket, calls } = bucketWith({
				[blobKey(a) as string]: 12_000_000,
				[blobKey(b) as string]: 12_000_000,
			});
			const r = await submissionSet(submissionCtx(store, bucket), {
				create: Object.fromEntries(drafts.map((emailId, i) => [`c${i}`, { identityId, emailId }])),
			});
			expect(Object.keys(r.response.created as Args)).toEqual(["c0", "c1", "c2"]);
			expect(calls.get).toBe(2);
		});
	});

	it("parses a blob many emails share once", async () => {
		const object = "r14-shared-blob";
		const identityId = await identityOf(object);
		await inAccount(object, async (store) => {
			const raw = enc(
				"From: Alex <alex@household.test>\r\nTo: ann@example.com\r\nSubject: s\r\n\r\nx\r\n",
			);
			const blobId = await writeBlob(env.BLOBS, raw);
			const drafts = Array.from({ length: 20 }, () =>
				insert(store, blobId, baseParse(raw), "drafts"),
			);
			const { bucket, calls } = bucketWith();
			const r = await submissionSet(submissionCtx(store, bucket), {
				create: Object.fromEntries(drafts.map((emailId, i) => [`c${i}`, { identityId, emailId }])),
			});
			expect(Object.keys(r.response.created as Args)).toHaveLength(20);
			expect(calls.get).toBe(1);
		});
	});
});

describe("Codex P2 mail.ts:2365: ownership checks share the charged read", () => {
	it("Email/parse charges a parent before checking a nested part and reads it once", async () => {
		await inAccount("r14-parse-once", async (store) => {
			const a = await writeBlob(env.BLOBS, twoDrafts("a"));
			// Only the email stored as part 1 exists: its parts need the message to verify.
			insert(store, `${a}_1`, parseEmail((await readBlob(env.BLOBS, `${a}_1`)) as Uint8Array));
			const b = await writeBlob(env.BLOBS, twoDrafts("b"));
			insert(store, b, parseEmail(twoDrafts("b")));
			const { bucket, calls } = bucketWith({
				[blobKey(a) as string]: 20_000_000,
				[blobKey(b) as string]: 20_000_000,
			});
			const ctx = { store, bucket, domain: "household.test" };
			// Charged before the read: the second parent is refused without reading either twice.
			const err = await emailParse(ctx, { blobIds: [`${a}_2`, `${b}_1`] }).catch((e) => e);
			expect((err as MethodError).type).toBe("requestTooLarge");
			expect(calls.get).toBe(0);
			const small = bucketWith();
			const r = await emailParse(
				{ store, bucket: small.bucket, domain: "household.test" },
				{ blobIds: [`${a}_1`, `${b}_1`, `${a}_2`, `${a}_4`] },
			);
			// _2 (the nested root of _1, a bare text body) is found; _4, the second draft's root,
			// is outside it.
			expect(Object.keys(r.parsed as Args).sort()).toEqual([`${a}_1`, `${b}_1`].sort());
			expect(r.notParsable).toEqual([`${a}_2`]);
			expect(r.notFound).toEqual([`${a}_4`]);
			expect(small.calls.get).toBe(2);
		});
	});

	it("Email/import reads each parent once", async () => {
		await inAccount("r14-import-once", async (store) => {
			const a = await writeBlob(env.BLOBS, twoDrafts("a"));
			insert(store, a, parseEmail(twoDrafts("a")));
			const inbox = mailboxByRole(store, "inbox") as string;
			const { bucket, calls } = bucketWith();
			const r = await emailImport(
				{ store, bucket, domain: "household.test" },
				{
					emails: {
						x: { blobId: `${a}_1`, mailboxIds: { [inbox]: true } },
						y: { blobId: `${a}_3`, mailboxIds: { [inbox]: true } },
					},
				},
			);
			expect(Object.keys(r.created as Args)).toEqual(["x", "y"]);
			expect(calls.get).toBe(1);
		});
	});
});

const INNER =
	'From: b@example.com\r\nSubject: second\r\nContent-Type: multipart/alternative; boundary="i"\r\n\r\n--i\r\nContent-Type: text/plain\r\n\r\nsecond text\r\n--i\r\nContent-Type: text/html\r\n\r\n<p>second html</p>\r\n--i--\r\n';
const MIDDLE = `From: m@example.com\r\nSubject: first\r\nContent-Type: multipart/mixed; boundary="m"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nfirst\r\n--m\r\nContent-Type: message/rfc822\r\n\r\n${INNER}\r\n--m--\r\n`;
/** 0 mixed, 1 text, 2 MIDDLE (3 mixed, 4 text, 5 INNER (6, 7 text, 8 html)), 9 sibling. */
const OUTER = (type: string, body = MIDDLE) =>
	enc(
		`From: o@example.com\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: text/plain\r\n\r\nsee\r\n--o\r\nContent-Type: ${type}\r\n\r\n${body}\r\n--o\r\nContent-Type: text/plain\r\n\r\nsibling secret\r\n--o--\r\n`,
	);

describe("Codex P2 mail.ts:869: parts of nested emails", () => {
	it("names the text and HTML of a second-level forward, and no sibling", async () => {
		await inAccount("r14-second-level", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, OUTER("message/rfc822"));
			const bytes = (await readBlob(env.BLOBS, `${base}_5`)) as Uint8Array;
			expect(dec(bytes)).toContain("Subject: second");
			const id = insert(store, `${base}_5`, parseEmail(bytes));
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["textBody", "htmlBody"],
				bodyProperties: ["blobId", "type"],
			});
			const got = (r.list as Args[])[0] as Record<string, { blobId: string }[]>;
			const text = got.textBody?.[0]?.blobId as string;
			const html = got.htmlBody?.[0]?.blobId as string;
			expect(text).toBe(`${base}_7`);
			expect(html).toBe(`${base}_8`);
			for (const [blob, want] of [
				[text, "second text"],
				[html, "second html"],
			] as const) {
				expect(await knownBlob(store, env.BLOBS, blob)).toBe(true);
				expect(dec(await readBlob(env.BLOBS, blob))).toContain(want);
			}
			// The outer sibling and the middle message's own parts stay out.
			for (const n of [1, 3, 4, 9])
				expect(await knownBlob(store, env.BLOBS, `${base}_${n}`)).toBe(false);
		});
	});

	it("names the parts of an .eml attached as octet-stream within its own bytes", async () => {
		const eml =
			'From: e@example.com\r\nContent-Type: multipart/mixed; boundary="e"\r\n\r\n--e\r\nContent-Type: text/plain\r\n\r\nlook\r\n--e\r\nContent-Type: image/png\r\nContent-Disposition: attachment; filename=photo.png\r\n\r\nPHOTO\r\n--e--\r\n';
		await inAccount("r14-octet-photo", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, OUTER("application/octet-stream", eml));
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			const id = insert(store, `${base}_2`, parseEmail(bytes));
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["attachments"],
				bodyProperties: ["blobId", "name", "size"],
			});
			const photo = ((r.list as Args[])[0] as Args).attachments as {
				blobId: string;
				size: number;
			}[];
			expect(photo).toHaveLength(1);
			const blob = photo[0]?.blobId as string;
			expect(blob).toMatch(new RegExp(`^${base}_2_\\d+$`));
			expect(await knownBlob(store, env.BLOBS, blob)).toBe(true);
			expect(dec(await readBlob(env.BLOBS, blob))).toBe("PHOTO");
			// The outer sibling stays out, and so does an inner id of a part no email owns.
			expect(await knownBlob(store, env.BLOBS, `${base}_3`)).toBe(false);
			expect(await knownBlob(store, env.BLOBS, `${base}_3_0`)).toBe(false);
			// Email/set can attach it.
			const drafts = mailboxByRole(store, "drafts") as string;
			const set = await emailSet(ctx, {
				create: {
					d: {
						mailboxIds: { [drafts]: true },
						from: [{ email: "alex@household.test" }],
						subject: "fwd photo",
						attachments: [{ blobId: blob, type: "image/png", name: "photo.png" }],
					},
				},
			});
			const created = (set.created as Record<string, { blobId: string }>).d?.blobId as string;
			expect(dec(await readBlob(env.BLOBS, created))).toContain(btoa("PHOTO"));
		});
	});
});

describe("Codex P2 parse.rs:328 and P3 mail.ts:103", () => {
	it("refuses to send HTML whose base URI is an enclosing Content-Location", () => {
		const raw = enc(
			'From: Alex <alex@household.test>\r\nContent-Location: https://example.com/dir/\r\nContent-Type: multipart/alternative; boundary="a"\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nhi\r\n--a\r\nContent-Type: text/html\r\n\r\n<a href="page.html">p</a>\r\n--a--\r\n',
		);
		const p = parseEmail(raw);
		expect(p.rebuildable).toBe(false);
		expect(p.parseVersion).toBe(4);
	});

	it("accepts only uppercase T and a terminal Z", () => {
		expect(utcDateMs("2026-12-01T10:00:00Z")).toBe(Date.UTC(2026, 11, 1, 10));
		expect(utcDateMs("2026-12-01T10:00:00.5Z")).toBe(Date.UTC(2026, 11, 1, 10, 0, 0, 500));
		for (const bad of [
			"2026-12-01T10:00:00+03:00",
			"2026-12-01T10:00:00-00:00",
			"2026-12-01t10:00:00Z",
			"2026-12-01T10:00:00z",
			"2026-02-30T10:00:00Z",
		])
			expect(utcDateMs(bad)).toBeNull();
	});
});

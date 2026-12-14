// Review round 15, mail: part ids of a legacy nested email past its nested emails, attachment
// sizes and shared reads, absent parents, and the size of the submission checks.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { blobKey, readBlob, writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	emailGet,
	emailSet,
	ensureDefaultMailboxes,
	insertEmail,
	knownBlob,
	type MailContext,
	mailboxByRole,
} from "../src/jmap/mail";
import { ParentReads, tooLarge } from "../src/jmap/parents";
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

const photo = (name: string, body: string) =>
	`Content-Type: image/png\r\nContent-Disposition: attachment; filename=${name}\r\n\r\n${body}\r\n`;

/** A message whose part 2 is `inner` as message/rfc822, then a sibling. */
const outer = (inner: string) =>
	enc(
		`From: o@example.com\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: text/plain\r\n\r\nsee\r\n--o\r\nContent-Type: message/rfc822\r\n\r\n${inner}\r\n--o\r\nContent-Type: text/plain\r\n\r\nsibling secret\r\n--o--\r\n`,
	);

async function attachmentsOf(ctx: MailContext, id: string) {
	const r = await emailGet(ctx, {
		ids: [id],
		properties: ["attachments"],
		bodyProperties: ["blobId", "name", "size"],
	});
	return ((r.list as Args[])[0] as Args).attachments as {
		blobId: string;
		name: string | null;
		size: number;
	}[];
}

describe("Codex P2 mail.ts:1524, :2336: a legacy nested email's parts past its nested emails", () => {
	it("names photo.png after 16 imported forwards with an id that downloads", async () => {
		const forwards = Array.from(
			{ length: 16 },
			(_, i) =>
				`--e\r\nContent-Type: message/rfc822\r\n\r\nFrom: f${i}@example.com\r\nSubject: f${i}\r\n\r\nforward ${i}\r\n`,
		).join("");
		const inner = `From: e@example.com\r\nSubject: bundle\r\nContent-Type: multipart/mixed; boundary="e"\r\n\r\n${forwards}--e\r\n${photo("photo.png", "PHOTO")}--e--\r\n`;
		await inAccount("r15-sixteen-forwards", async (store, ctx) => {
			const raw = outer(inner);
			const base = await writeBlob(env.BLOBS, raw);
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			const id = insert(store, `${base}_2`, parseEmail(bytes));
			// Each forward imported as a part of the same message (before imports copied parts).
			// Part k of the email stored as part 2 is part 3 + k of the message (emailPartBlobId).
			const nested = parseEmail(bytes)
				.parts.filter((p) => p.type === "message/rfc822")
				.map((p) => 3 + p.partId);
			expect(nested).toHaveLength(16);
			for (const n of nested) {
				const fwd = dec(await readBlob(env.BLOBS, `${base}_${n}`));
				expect(fwd).toMatch(/^From: f\d+@example.com/);
				insert(store, `${base}_${n}`, parseEmail(enc(fwd)));
			}
			const list = await attachmentsOf(ctx, id);
			const png = list.find((a) => a.name === "photo.png")?.blobId as string;
			expect(png).toMatch(new RegExp(`^${base}_2_\\d+$`));
			expect(await knownBlob(store, env.BLOBS, png)).toBe(true);
			expect(dec(await readBlob(env.BLOBS, png))).toBe("PHOTO");
			// Every id Email/get gives downloads.
			for (const a of list) expect(await knownBlob(store, env.BLOBS, a.blobId)).toBe(true);
		});
	});
});

describe("Codex P2 mail.ts:1955 and P3 mail.ts:2056: attachments from one message", () => {
	it("attaches two 5-byte photos from a 12.6 MB legacy nested email, reading it once", async () => {
		const inner = `From: e@example.com\r\nContent-Type: multipart/mixed; boundary="e"\r\n\r\n--e\r\nContent-Type: text/plain\r\n\r\nlook\r\n--e\r\n${photo("a.png", "AAAAA")}--e\r\n${photo("b.png", "BBBBB")}--e--\r\n`;
		await inAccount("r15-two-photos", async (store) => {
			const base = await writeBlob(env.BLOBS, outer(inner));
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			const id = insert(store, `${base}_2`, parseEmail(bytes));
			const { bucket, calls } = bucketWith({ [blobKey(base) as string]: 12_600_000 });
			const ctx = { store, bucket, domain: "household.test" };
			const list = await attachmentsOf(ctx, id);
			expect(list.map((a) => a.size)).toEqual([5, 5]);
			calls.get = 0;
			const drafts = mailboxByRole(store, "drafts") as string;
			const set = await emailSet(ctx, {
				create: {
					d: {
						mailboxIds: { [drafts]: true },
						from: [{ email: "alex@household.test" }],
						attachments: list.map((a) => ({ blobId: a.blobId, type: "image/png" })),
					},
				},
			});
			const created = (set.created as Record<string, { blobId: string }>).d?.blobId as string;
			expect(created).toBeTruthy();
			const out = dec(await readBlob(env.BLOBS, created));
			expect(out).toContain(btoa("AAAAA"));
			expect(out).toContain(btoa("BBBBB"));
			expect(calls.get).toBe(1);
		});
	});

	it("reads a whole .eml and one of its parts once", async () => {
		const eml = `From: e@example.com\r\nContent-Type: multipart/mixed; boundary="e"\r\n\r\n--e\r\nContent-Type: text/plain\r\n\r\nlook\r\n--e\r\n${photo("a.png", "AAAAA")}--e--\r\n`;
		await inAccount("r15-whole-and-part", async (store) => {
			const blob = await writeBlob(env.BLOBS, enc(eml));
			insert(store, blob, parseEmail(enc(eml)));
			const { bucket, calls } = bucketWith();
			const drafts = mailboxByRole(store, "drafts") as string;
			const set = await emailSet(
				{ store, bucket, domain: "household.test" },
				{
					create: {
						d: {
							mailboxIds: { [drafts]: true },
							from: [{ email: "alex@household.test" }],
							attachments: [
								{ blobId: blob, type: "message/rfc822" },
								{ blobId: `${blob}_2`, type: "image/png" },
							],
						},
					},
				},
			);
			const created = (set.created as Record<string, { blobId: string }>).d?.blobId as string;
			const out = dec(await readBlob(env.BLOBS, created));
			expect(out).toContain("Content-Type: message/rfc822");
			expect(out).toContain("QUFBQUE=");
			expect(calls.get).toBe(1);
		});
	});
});

describe("Codex P2 parents.ts:55: absent parents", () => {
	it("records a parent R2 lacks, never fetches it, and lets the first present one through", async () => {
		const present = await writeBlob(env.BLOBS, enc("present"));
		const late = `b${"0".repeat(63)}1`;
		await env.BLOBS.delete(blobKey(late) as string);
		const { bucket, calls } = bucketWith({ [blobKey(present) as string]: 32_000_000 });
		const reads = new ParentReads(bucket, 1_000_000, tooLarge("messages", 1_000_000, "ask less"));
		await reads.charge(`${late}_1`);
		// The first present parent goes through though it is over the budget.
		await reads.charge(present);
		expect(reads.bytes).toBe(32_000_000);
		// Written after the charge: still absent for this invocation, and not read.
		await env.BLOBS.put(blobKey(late) as string, enc("late upload"));
		expect(await reads.read(`${late}_1`)).toBeNull();
		expect(calls.get).toBe(0);
		expect(dec(await reads.read(present))).toBe("present");
		expect(calls.get).toBe(1);
		// A second present parent is refused.
		const other = await writeBlob(env.BLOBS, enc("other"));
		const err = await reads.charge(other).catch((e) => e);
		expect((err as MethodError).type).toBe("requestTooLarge");
		await env.BLOBS.delete(blobKey(late) as string);
	});
});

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

describe("Codex P3 submission.ts:620: the checks hold addresses, not display names", () => {
	it("submits a 178-draft batch whose recipients have long display names", async () => {
		const object = "r15-long-names";
		const identityId = await identityOf(object);
		await inAccount(object, async (store) => {
			const name = "N".repeat(900);
			const drafts: string[] = [];
			for (let d = 0; d < 178; d++) {
				const to = Array.from({ length: 50 }, (_, i) => `"${name}" <r${i}@example.com>`).join(
					",\r\n ",
				);
				const raw = enc(
					`From: Alex <alex@household.test>\r\nTo: ${to}\r\nSubject: d${d}\r\n\r\nx\r\n`,
				);
				const blobId = await writeBlob(env.BLOBS, raw);
				// The base release's flags, so sending parses each message again.
				const p = { ...parseEmail(raw) } as Record<string, unknown>;
				delete p.parseVersion;
				delete p.fromAddresses;
				drafts.push(insert(store, blobId, p as unknown as ParsedEmail, "drafts"));
			}
			const ctx: SubmissionContext = {
				store,
				bucket: env.BLOBS,
				domain: "household.test",
				allowedSenders: ["alex@household.test"],
				sendEnabled: true,
				scheduled: () => {},
			};
			const r = await submissionSet(ctx, {
				create: Object.fromEntries(drafts.map((emailId, i) => [`c${i}`, { identityId, emailId }])),
			});
			expect(Object.keys(r.response.created as Args)).toHaveLength(178);
		});
	});
});

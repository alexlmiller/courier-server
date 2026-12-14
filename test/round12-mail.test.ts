// Review round 12, mail: complete submission checks, structures sending can't rebuild, Email/get
// budgets and fallbacks, nested part blob ids, the Email/import parse budget, receivedAt, address
// parsing, mailbox tree order and query filters.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { readBlob, writeBlob } from "../src/account/blobs";
import { runSend, type SendDeps } from "../src/account/outbound";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	emailGet,
	emailPartBlobId,
	ensureDefaultMailboxes,
	headersWhole,
	insertEmail,
	knownBlob,
	type MailContext,
	mailboxByRole,
	rawHeaders,
} from "../src/jmap/mail";
import type { MethodError } from "../src/jmap/protocol";
import { type ParsedEmail, parseEmail, parseOutbound } from "../src/mailcore";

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
	const hit = r.find(([n, , c]) => c === id && n === "error");
	return hit?.[1].type as string | undefined;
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
		sent: role("sent"),
	};
}

const enc = (s: string) => new TextEncoder().encode(s);

function inAccount<T>(name: string, fn: (store: Store, ctx: MailContext) => Promise<T> | T) {
	return runInDurableObject(namedStub(env, name), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		store.tx(() => ensureDefaultMailboxes(store));
		return fn(store, { store, bucket: env.BLOBS, domain: "household.test" });
	});
}

/** Puts `raw` in a mailbox with `parsed` as its stored parse; returns the email and blob ids. */
async function addEmail(
	store: Store,
	raw: Uint8Array,
	parsed = parseEmail(raw),
	role = "inbox",
	keywords: string[] = [],
) {
	const blobId = await writeBlob(env.BLOBS, raw);
	const box = mailboxByRole(store, role) as string;
	const id = store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: null,
			parsed,
			receivedAt: Date.now(),
			mailboxIds: [box],
			keywords,
		}),
	);
	return { id, blobId };
}

/** A stored parse as mailcore wrote it before `truncated`, `rebuildable` and the From counts. */
function legacyParse(raw: Uint8Array): ParsedEmail {
	const p = { ...parseEmail(raw) } as Record<string, unknown>;
	for (const k of [
		"truncated",
		"rebuildable",
		"parseVersion",
		"fromAddresses",
		"fromCount",
		"headersTruncated",
	])
		delete p[k];
	return p as unknown as ParsedEmail;
}

/** 450 attachments, 30 To and 15 Bcc: every list is past the stored parse's budget. */
function wideDraft(): Uint8Array {
	const name = "n".repeat(900);
	const list = (p: string, n: number) =>
		Array.from({ length: n }, (_, i) => `"${name}" <${p}${i}@example.com>`).join(",\r\n ");
	const lines = [
		"From: Alex <alex@household.test>",
		`To: ${list("t", 30)}`,
		`Bcc: ${list("b", 15)}`,
		"Subject: Wide",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		`See attached. ${"word ".repeat(14_000)}`,
	];
	for (let i = 0; i < 450; i++)
		lines.push(
			"--b",
			"Content-Type: application/octet-stream",
			`Content-Disposition: attachment; filename="${"a".repeat(600)}${i}.bin"`,
			"",
			`x${i}`,
		);
	lines.push("--b--", "");
	return enc(lines.join("\r\n"));
}

const SIGNED = enc(
	[
		"From: Alex <alex@household.test>",
		"To: ann@example.com",
		"Subject: Signed",
		'Content-Type: multipart/signed; protocol="application/pgp-signature"; micalg=pgp-sha256; boundary="s"',
		"",
		"--s",
		"Content-Type: text/plain",
		"",
		"terms attached",
		"--s",
		"Content-Type: application/pgp-signature",
		"",
		"-----BEGIN PGP SIGNATURE-----",
		"-----END PGP SIGNATURE-----",
		"--s--",
		"",
	].join("\r\n"),
);

const PLAIN_DRAFT = enc(
	["From: Alex <alex@household.test>", "To: ann@example.com", "Subject: Hi", "", "hello", ""].join(
		"\r\n",
	),
);

function sendDeps(store: Store, sent: Args[]): SendDeps {
	return {
		store,
		bucket: env.BLOBS,
		email: {
			send: async (m: Args) => {
				sent.push(m);
				return { messageId: "<cf-r12@cf>" };
			},
		} as unknown as SendEmail,
		sendEnabled: true,
	};
}

// ---------------------------------------------------------------------------------------------

describe("Codex P1-1, agy P1-2: a create reads every recipient", () => {
	it("builds the envelope from all 45 recipients of a draft whose stored parse was cut", async () => {
		const object = "r12-wide-envelope";
		const { identityId } = await setup(object);
		const raw = wideDraft();
		const stored = parseEmail(raw);
		expect(stored.truncated).toBe(true);
		expect((stored.to ?? []).length).toBeLessThan(30);
		const whole = parseOutbound(raw);
		expect(whole.to).toHaveLength(30);
		expect(whole.bcc).toHaveLength(15);
		const emailId = await inAccount(object, async (store) => {
			const { id } = await addEmail(store, raw, stored, "drafts", ["$draft"]);
			return id;
		});
		const r = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", create: { s: { identityId, emailId } } }, "s"],
		]);
		const created = pick(r, "s").created as Record<string, { id: string }>;
		const submissionId = created.s?.id as string;
		expect(submissionId).toBeTruthy();
		const sent: Args[] = [];
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const envelope = JSON.parse(
				store.one<{ envelope: string }>("SELECT envelope FROM outbox WHERE id = ?", submissionId)
					?.envelope as string,
			) as { rcptTo: { email: string }[] };
			expect(envelope.rcptTo).toHaveLength(45);
			expect(
				store.one<{ n: number }>(
					"SELECT COUNT(*) AS n FROM recipient_status WHERE submission_id = ?",
					submissionId,
				)?.n,
			).toBe(45);
			expect(await runSend(sendDeps(store, sent), submissionId)).toBe(true);
		});
		expect(sent[0]?.to).toHaveLength(30);
		expect(sent[0]?.bcc).toHaveLength(15);
		expect(sent[0]?.attachments).toHaveLength(450);
	});

	it("refuses a create over 50 recipients instead of dropping them", async () => {
		const object = "r12-too-many";
		const { identityId } = await setup(object);
		const to = Array.from(
			{ length: 51 },
			(_, i) => `"${"n".repeat(900)}" <t${i}@example.com>`,
		).join(",\r\n ");
		const raw = enc(`From: Alex <alex@household.test>\r\nTo: ${to}\r\nSubject: s\r\n\r\nx\r\n`);
		const emailId = await inAccount(object, async (store) => {
			const { id } = await addEmail(store, raw, parseEmail(raw), "drafts", ["$draft"]);
			return id;
		});
		const r = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", create: { s: { identityId, emailId } } }, "s"],
		]);
		const notCreated = pick(r, "s").notCreated as Record<string, Args>;
		expect(notCreated.s?.type).toBe("tooManyRecipients");
	});
});

describe("Codex P1-2, P1-3, agy P2-8: drafts sending can't carry whole", () => {
	it("refuses a legacy snapshot it can't rebuild and leaves the draft in place", async () => {
		const object = "r12-legacy-signed";
		const { identityId } = await setup(object);
		const emailId = await inAccount(object, async (store) => {
			const { id } = await addEmail(store, SIGNED, legacyParse(SIGNED), "drafts", ["$draft"]);
			return id;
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
		const notCreated = pick(r, "s").notCreated as Record<string, Args>;
		expect(notCreated.s?.type).toBe("invalidEmail");
		// The draft is untouched: nothing was queued, so onSuccessDestroyEmail never ran.
		expect((pick(r, "g").list as Args[])[0]?.id).toBe(emailId);
		expect(pick(r, "g").notFound).toEqual([]);
	});

	it("refuses a signed message on a current parse, and sends a legacy plain draft", async () => {
		const object = "r12-signed-and-legacy";
		const { identityId } = await setup(object);
		const ids = await inAccount(object, async (store) => {
			const signed = await addEmail(store, SIGNED, parseEmail(SIGNED), "drafts", ["$draft"]);
			const plain = await addEmail(store, PLAIN_DRAFT, legacyParse(PLAIN_DRAFT), "drafts", [
				"$draft",
			]);
			return { signed: signed.id, plain: plain.id };
		});
		expect(parseEmail(SIGNED).rebuildable).toBe(false);
		const r = await jmap(object, [
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { s: { identityId, emailId: ids.signed } } },
				"s",
			],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: { p: { identityId, emailId: ids.plain } },
					onSuccessDestroyEmail: ["#p"],
				},
				"p",
			],
			["Email/get", { accountId: "alex", ids: [ids.plain], properties: ["id"] }, "g"],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).s?.type).toBe("invalidEmail");
		expect((pick(r, "p").created as Record<string, Args>).p?.id).toBeTruthy();
		// A legacy parse is no reason to refuse: the message is read and sent, and the draft goes.
		expect(pick(r, "g").notFound).toEqual([ids.plain]);
	});

	it("refuses a create whose message is gone", async () => {
		const object = "r12-missing-blob";
		const { identityId } = await setup(object);
		const emailId = await inAccount(object, (store) => {
			const box = mailboxByRole(store, "drafts") as string;
			return store.tx(() =>
				insertEmail(store, {
					blobId: `b${"5".repeat(64)}`,
					receiptId: null,
					parsed: legacyParse(PLAIN_DRAFT),
					receivedAt: Date.now(),
					mailboxIds: [box],
					keywords: ["$draft"],
				}),
			);
		});
		const r = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", create: { s: { identityId, emailId } } }, "s"],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).s?.type).toBe("invalidEmail");
	});
});

describe("Codex P2: Email/get headers and parts", () => {
	it("reads a clipped header block from the message and refuses an unbounded one", async () => {
		await inAccount("r12-headers", async (store, ctx) => {
			const raw = enc(
				`From: a@example.com\r\nX-Edition: first\r\n${"X-Pad: p\r\n".repeat(600)}X-Edition: last\r\n\r\nbody\r\n`,
			);
			const stored = parseEmail(raw);
			expect(stored.headersTruncated).toBe(true);
			const { id } = await addEmail(store, raw, stored);
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["headers", "header:X-Edition:asText"],
			});
			const got = (r.list as Args[])[0] as Args;
			expect((got.headers as [string, string][]).length).toBe(603);
			// The last field of a name wins (RFC 8621 section 4.1.3), and the stored parse stops at
			// mailcore's 500: only the raw header block holds this one.
			expect(got["header:X-Edition:asText"]).toBe("last");
		});
	});

	it("re-reads a field a parse from before the version flag may have clipped", async () => {
		await inAccount("r12-legacy-clipped", async (store, ctx) => {
			const long = Array.from({ length: 400 }, () => "w".repeat(70)).join("\r\n ");
			const raw = enc(`From: a@example.com\r\nX-Long: ${long}\r\n\r\nbody\r\n`);
			const current = parseEmail(raw);
			expect(current.headersTruncated).toBe(true);
			// Old mailcore clipped the value at 16 KiB and said nothing (no parseVersion).
			const legacy = { ...current, headersTruncated: false } as Record<string, unknown>;
			delete legacy.parseVersion;
			expect(headersWhole(legacy as unknown as ParsedEmail)).toBe(false);
			const { id } = await addEmail(store, raw, legacy as unknown as ParsedEmail);
			const r = await emailGet(ctx, { ids: [id], properties: ["header:X-Long:asText"] });
			expect((r.list as Args[])[0]?.["header:X-Long:asText"]).toHaveLength(400 * 70 + 399);
		});
	});

	it("refuses a header block with more fields than it can scan", async () => {
		await inAccount("r12-header-flood", async (store, ctx) => {
			const raw = enc(`From: a@example.com\r\n${"X-H: v\r\n".repeat(10_001)}\r\nbody\r\n`);
			const { id } = await addEmail(store, raw);
			expect(rawHeaders(raw)).toBeNull();
			let type: string | null = null;
			try {
				await emailGet(ctx, { ids: [id], properties: ["headers"] });
			} catch (e) {
				type = (e as MethodError).type;
			}
			expect(type).toBe("requestTooLarge");
		});
	});

	it("answers notFound for a message destroyed while its blob was read", async () => {
		await inAccount("r12-get-destroyed", async (store, ctx) => {
			const raw = enc("From: a@example.com\r\nSubject: s\r\n\r\nbody\r\n");
			const { id } = await addEmail(store, raw);
			const bucket = {
				head: (k: string) => env.BLOBS.head(k),
				get: async (k: string) => {
					const obj = await env.BLOBS.get(k);
					store.tx(() => store.run("DELETE FROM email WHERE id = ?", id));
					return obj;
				},
			} as unknown as R2Bucket;
			const r = await emailGet(
				{ ...ctx, bucket },
				{ ids: [id], properties: ["id", "bodyValues"], fetchAllBodyValues: true },
			);
			expect(r.list).toEqual([]);
			expect(r.notFound).toEqual([id]);
		});
	});

	it("names the parts of an email that is itself a part of another message", async () => {
		const inner = [
			"From: in@example.com",
			"Subject: inner",
			'Content-Type: multipart/mixed; boundary="i"',
			"",
			"--i",
			"Content-Type: text/plain",
			"",
			"inner text",
			"--i",
			"Content-Type: text/html",
			"",
			"<p>inner html</p>",
			"--i--",
			"",
		].join("\r\n");
		const outer = enc(
			[
				"From: out@example.com",
				'Content-Type: multipart/mixed; boundary="o"',
				"",
				"--o",
				"Content-Type: text/plain",
				"",
				"see attached",
				"--o",
				"Content-Type: message/rfc822",
				"",
				inner,
				"--o--",
				"",
			].join("\r\n"),
		);
		await inAccount("r12-nested-part", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, outer);
			const bytes = (await readBlob(env.BLOBS, `${base}_2`)) as Uint8Array;
			expect(bytes).not.toBeNull();
			const box = mailboxByRole(store, "inbox") as string;
			const id = store.tx(() =>
				insertEmail(store, {
					blobId: `${base}_2`,
					receiptId: null,
					parsed: parseEmail(bytes),
					receivedAt: Date.now(),
					mailboxIds: [box],
					keywords: [],
				}),
			);
			expect(emailPartBlobId(`${base}_2`, 1)).toBe(`${base}_4`);
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["textBody", "htmlBody"],
				bodyProperties: ["partId", "blobId", "type"],
			});
			const got = (r.list as Args[])[0] as Args;
			const parts = (p: string) => got[p] as { blobId: string; type: string }[];
			expect(parts("textBody").find((x) => x.type === "text/plain")?.blobId).toBe(`${base}_4`);
			expect(parts("htmlBody").find((x) => x.type === "text/html")?.blobId).toBe(`${base}_5`);
			// The id names a blob of this account and reads back as that part.
			expect(await knownBlob(store, env.BLOBS, `${base}_4`)).toBe(true);
			expect(await knownBlob(store, env.BLOBS, `${base}_9`)).toBe(false);
			const part = (await readBlob(env.BLOBS, `${base}_4`)) as Uint8Array;
			expect(new TextDecoder().decode(part)).toContain("inner text");
		});
	});
});

describe("Codex P2: one read for the emails of one message", () => {
	it("reads the message once and counts its own size, not the parts'", async () => {
		const inner = (n: string) =>
			`From: ${n}@example.com\r\nSubject: ${n}\r\nContent-Type: text/plain\r\n\r\n${n} body\r\n`;
		const outer = enc(
			[
				"From: out@example.com",
				'Content-Type: multipart/mixed; boundary="o"',
				"",
				"--o",
				"Content-Type: message/rfc822",
				"",
				inner("one"),
				"--o",
				"Content-Type: message/rfc822",
				"",
				inner("two"),
				"--o--",
				"",
			].join("\r\n"),
		);
		await inAccount("r12-shared-read", async (store, ctx) => {
			const base = await writeBlob(env.BLOBS, outer);
			const box = mailboxByRole(store, "inbox") as string;
			const ids: string[] = [];
			// mailcore numbers a nested message's parts right after it: 1 and 3 are the messages.
			for (const partId of [1, 3]) {
				const bytes = (await readBlob(env.BLOBS, `${base}_${partId}`)) as Uint8Array;
				ids.push(
					store.tx(() =>
						insertEmail(store, {
							blobId: `${base}_${partId}`,
							receiptId: null,
							parsed: parseEmail(bytes),
							receivedAt: Date.now(),
							mailboxIds: [box],
							keywords: [],
						}),
					),
				);
			}
			let gets = 0;
			let heads = 0;
			const bucket = {
				head: (k: string) => {
					heads++;
					return env.BLOBS.head(k);
				},
				get: (k: string) => {
					gets++;
					return env.BLOBS.get(k);
				},
			} as unknown as R2Bucket;
			const r = await emailGet(
				{ ...ctx, bucket },
				{ ids, properties: ["id", "bodyValues"], fetchAllBodyValues: true },
			);
			const values = (r.list as Args[]).map(
				(x) => Object.values(x.bodyValues as Record<string, { value: string }>)[0]?.value,
			);
			expect(values).toEqual(["one body\r\n", "two body\r\n"]);
			// One R2 read for both emails, and one head for the size the budget is charged.
			expect(gets).toBe(1);
			expect(heads).toBe(1);
		});
	});
});

describe("agy P2-8: an inline part of a multipart/related", () => {
	it("is sent inline with its Content-ID, without a disposition of its own", async () => {
		const object = "r12-related-cid";
		const { identityId } = await setup(object);
		const raw = enc(
			[
				"From: Alex <alex@household.test>",
				"To: ann@example.com",
				"Subject: Logo",
				'Content-Type: multipart/related; type="text/html"; boundary="r"',
				"",
				"--r",
				"Content-Type: text/html",
				"",
				'<p><img src="cid:logo@household.test"></p>',
				"--r",
				"Content-Type: image/png",
				"Content-ID: <logo@household.test>",
				"",
				"PNG",
				"--r--",
				"",
			].join("\r\n"),
		);
		expect(parseEmail(raw).rebuildable).toBe(true);
		const emailId = await inAccount(object, async (store) => {
			const { id } = await addEmail(store, raw, parseEmail(raw), "drafts", ["$draft"]);
			return id;
		});
		const r = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", create: { s: { identityId, emailId } } }, "s"],
		]);
		const submissionId = (pick(r, "s").created as Record<string, { id: string }>).s?.id as string;
		const sent: Args[] = [];
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(await runSend(sendDeps(store, sent), submissionId)).toBe(true);
		});
		const attachments = sent[0]?.attachments as Args[];
		expect(attachments).toHaveLength(1);
		expect(attachments[0]?.disposition).toBe("inline");
		expect(attachments[0]?.contentId).toBe("logo@household.test");
	});
});

describe("Codex P2 / agy P2-6: the Email/import parse budget", () => {
	it("refuses a call whose parses don't fit", async () => {
		const object = "r12-import-budget";
		const { inbox } = await setup(object);
		const raw = wideDraft();
		const blobId = await writeBlob(env.BLOBS, raw);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
		const emails: Record<string, unknown> = {};
		for (let i = 0; i < 50; i++) emails[`e${i}`] = { blobId, mailboxIds: { [inbox]: true } };
		const r = await jmap(object, [["Email/import", { accountId: "alex", emails }, "i"]]);
		expect(errorOf(r, "i")).toBe("requestTooLarge");
		// The parses, not the bytes read: 50 of these messages are under the read budget.
		expect(r.find(([, , c]) => c === "i")?.[1].description).toContain("message structures");
		const q = await jmap(object, [["Email/query", { accountId: "alex" }, "q"]]);
		expect(pick(q, "q").ids).toEqual([]);
	});
});

describe("Codex P3, agy P3-2, P3-3: dates, addresses and the mailbox tree", () => {
	it("refuses a receivedAt day the month doesn't have", async () => {
		const object = "r12-feb30";
		const { inbox } = await setup(object);
		const raw = enc("From: a@example.com\r\nSubject: s\r\n\r\nx\r\n");
		const blobId = await writeBlob(env.BLOBS, raw);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
		const entry = (receivedAt: string) => ({
			blobId,
			mailboxIds: { [inbox]: true },
			receivedAt,
		});
		const r = await jmap(object, [
			[
				"Email/import",
				{
					accountId: "alex",
					emails: {
						bad: entry("2026-02-30T00:00:00Z"),
						hour: entry("2026-02-28T24:00:00Z"),
						zone: entry("2026-02-28T10:00:00+24:00"),
						good: entry("2026-02-28T10:00:00Z"),
					},
				},
				"i",
			],
		]);
		const notCreated = pick(r, "i").notCreated as Record<string, Args>;
		for (const k of ["bad", "hour", "zone"])
			expect(notCreated[k]?.properties).toEqual(["receivedAt"]);
		expect((pick(r, "i").created as Record<string, Args>).good?.id).toBeTruthy();
	});

	it("reads an address whose quoted local part holds an angle bracket, folded or not", async () => {
		await inAccount("r12-addresses", async (store, ctx) => {
			const raw = enc(
				'From: a@example.com\r\nTo: Team <"east>west"@example.org>,\r\n "Ann\r\n Smith" <ann@example.com>\r\nSubject: s\r\n\r\nx\r\n',
			);
			const { id } = await addEmail(store, raw);
			const r = await emailGet(ctx, { ids: [id], properties: ["header:To:asAddresses"] });
			const got = (r.list as Args[])[0]?.["header:To:asAddresses"] as {
				name: string | null;
				email: string;
			}[];
			expect(got[0]).toEqual({ name: "Team", email: '"east>west"@example.org' });
			expect(got[1]?.email).toBe("ann@example.com");
			expect(got[1]?.name).toBe("Ann Smith");
		});
	});

	it("sortAsTree keeps tree order when a parent didn't match the filter", async () => {
		const object = "r12-tree";
		await setup(object);
		const r = await jmap(object, [
			[
				"Mailbox/set",
				{
					accountId: "alex",
					create: {
						p: { name: "P", sortOrder: 10, isSubscribed: false },
						x: { name: "X", parentId: "#p", sortOrder: 90 },
						q: { name: "Q", sortOrder: 20, isSubscribed: false },
						y: { name: "Y", parentId: "#q", sortOrder: 10 },
					},
				},
				"c",
			],
			[
				"Mailbox/query",
				{
					accountId: "alex",
					filter: { isSubscribed: true },
					sort: [{ property: "sortOrder" }],
					sortAsTree: true,
				},
				"q",
			],
		]);
		const created = pick(r, "c").created as Record<string, { id: string }>;
		const ids = pick(r, "q").ids as string[];
		// X is in P's subtree and P sorts before Q, so X comes before Y whatever their own order.
		expect(ids.indexOf(created.x?.id as string)).toBeLessThan(ids.indexOf(created.y?.id as string));
		expect(ids).not.toContain(created.p?.id);
	});

	it("refuses a TrackingEvent filter value of the wrong type with invalidArguments", async () => {
		const object = "r12-tracking-filter";
		await setup(object);
		const r = await jmap(object, [
			["TrackingEvent/query", { accountId: "alex", filter: { submissionId: 5 } }, "n"],
			["TrackingEvent/query", { accountId: "alex", filter: { after: "nope" } }, "a"],
			["TrackingEvent/query", { accountId: "alex", filter: { bogus: "x" } }, "b"],
		]);
		expect(errorOf(r, "n")).toBe("invalidArguments");
		expect(errorOf(r, "a")).toBe("invalidArguments");
		expect(errorOf(r, "b")).toBe("unsupportedFilter");
	});
});

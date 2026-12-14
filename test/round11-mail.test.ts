// Review round 11, mail: complete sends, the parse budget, Email/get budgets and fallbacks, address
// parsing, collation, junk keywords, part blob ids and query paging.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { readBlob, splitPartBlobId, writeBlob } from "../src/account/blobs";
import { runSend, runSentCopy, type SendDeps } from "../src/account/outbound";
import { authenticatedFrom, singleFrom, spamVerdict } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	emailGet,
	ensureDefaultMailboxes,
	groupedAddressesOf,
	insertEmail,
	knownBlob,
	type MailContext,
	mailboxByRole,
	rawHeaders,
} from "../src/jmap/mail";
import type { MethodError } from "../src/jmap/protocol";
import { fromError } from "../src/jmap/submission";
import { type ParsedEmail, parseEmail } from "../src/mailcore";

type Responses = [string, Record<string, unknown>, string][];
type Args = Record<string, unknown>;
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/tracking",
	"https://alexmiller.net/jmap/spam",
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
		junk: role("junk"),
		sent: role("sent"),
	};
}

const enc = (s: string) => new TextEncoder().encode(s);

/** Imports `raw` as a draft; returns its id. */
async function importDraft(object: string, raw: Uint8Array, drafts: string): Promise<string> {
	const blobId = await writeBlob(env.BLOBS, raw);
	await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
	const r = await jmap(object, [
		[
			"Email/import",
			{
				accountId: "alex",
				emails: { d: { blobId, mailboxIds: { [drafts]: true }, keywords: { $draft: true } } },
			},
			"i",
		],
	]);
	const id = (pick(r, "i").created as Record<string, { id: string }> | null)?.d?.id;
	if (!id) throw new Error(JSON.stringify(r));
	return id;
}

/** A message with `n` small attachments whose long names push the stored parse over its budget. */
function manyAttachments(n: number, from = "alex@household.test"): Uint8Array {
	const lines = [
		`From: Alex <${from}>`,
		"To: ann@example.com",
		"Subject: Many",
		"Message-ID: <many@household.test>",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"See attached.",
	];
	for (let i = 0; i < n; i++)
		lines.push(
			"--b",
			"Content-Type: application/octet-stream",
			`Content-Disposition: attachment; filename="${"a".repeat(800)}${i}.bin"`,
			"",
			`x${i}`,
		);
	lines.push("--b--", "");
	return enc(lines.join("\r\n"));
}

function inAccount<T>(name: string, fn: (store: Store, ctx: MailContext) => Promise<T> | T) {
	return runInDurableObject(namedStub(env, name), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		store.tx(() => ensureDefaultMailboxes(store));
		return fn(store, { store, bucket: env.BLOBS, domain: "household.test" });
	});
}

async function addEmail(store: Store, bytes: Uint8Array, parsed = parseEmail(bytes)) {
	const blobId = await writeBlob(env.BLOBS, bytes);
	const inbox = mailboxByRole(store, "inbox") as string;
	const id = store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: null,
			parsed,
			receivedAt: Date.now(),
			mailboxIds: [inbox],
			keywords: [],
		}),
	);
	return { id, blobId };
}

async function rejects(p: Promise<unknown>): Promise<string | null> {
	try {
		await p;
		return null;
	} catch (e) {
		return (e as MethodError).type;
	}
}

// ---------------------------------------------------------------------------------------------

describe("Codex P1-1: a send carries every part of the message", () => {
	it("sends and files all 400 attachments when the stored parse was cut", async () => {
		const object = "r11-many-attachments";
		const { identityId, drafts } = await setup(object);
		const raw = manyAttachments(400);
		expect(parseEmail(raw).truncated).toBe(true);
		const emailId = await importDraft(object, raw, drafts);
		const r = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", create: { s: { identityId, emailId } } }, "s"],
		]);
		const submissionId = (pick(r, "s").created as Record<string, { id: string }>).s?.id as string;
		const sent: Args[] = [];
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const deps: SendDeps = {
				store,
				bucket: env.BLOBS,
				email: {
					send: async (m: Args) => {
						sent.push(m);
						return { messageId: "<cf-1@cf>" };
					},
				} as unknown as SendEmail,
				sendEnabled: true,
			};
			expect(await runSend(deps, submissionId)).toBe(true);
			await runSentCopy(deps, submissionId);
			const copy = store.one<{ blob_id: string }>(
				"SELECT e.blob_id FROM outbox o JOIN email e ON e.id = o.sent_copy_id WHERE o.id = ?",
				submissionId,
			);
			const bytes = (await readBlob(env.BLOBS, copy?.blob_id as string)) as Uint8Array;
			expect(parseEmail(bytes, 0, 0).attachments).toHaveLength(400);
		});
		expect(sent[0]?.attachments).toHaveLength(400);
	});

	it("refuses a message it can't rebuild before onSuccessDestroyEmail", async () => {
		const object = "r11-not-rebuildable";
		const { identityId, drafts } = await setup(object);
		const raw = enc(
			[
				"From: Alex <alex@household.test>",
				"To: ann@example.com",
				"Subject: Two texts",
				'Content-Type: multipart/mixed; boundary="b"',
				"",
				"--b",
				"Content-Type: text/plain",
				"",
				"one",
				"--b",
				"Content-Type: image/png",
				"Content-Disposition: inline",
				"",
				"PNG",
				"--b",
				"Content-Type: text/plain",
				"",
				"two",
				"--b--",
				"",
			].join("\r\n"),
		);
		expect(parseEmail(raw).rebuildable).toBe(false);
		const emailId = await importDraft(object, raw, drafts);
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
		expect(pick(r, "g").list).toHaveLength(1);
	});
});

describe("agy P1-1: the parse budget keeps essential fields and parts", () => {
	const padded = () => {
		const lines: string[] = [];
		for (let i = 0; i < 600; i++) lines.push(`X-Pad${i}: ${"p".repeat(300)}`);
		lines.push(
			"Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=paypal.com policy.dmarc=reject",
			'From: "PayPal" <service@paypal.com>',
			`Cc: ${Array.from({ length: 1000 }, (_, i) => `"${"n".repeat(200)}" <u${i}@example.com>`).join(", ")}`,
			`References: ${Array.from({ length: 1000 }, (_, i) => `<${"r".repeat(200)}${i}@x.example>`).join(" ")}`,
			'Content-Type: multipart/alternative; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"Pay now",
			"--b",
			"Content-Type: text/html",
			"",
			"<p>Pay now</p>",
			"--b--",
			"",
		);
		return enc(lines.join("\r\n"));
	};

	it("a padded spoof still fails DMARC", () => {
		const raw = padded();
		expect(raw.length).toBeGreaterThan(290_000);
		const parsed = parseEmail(raw);
		expect(parsed.truncated).toBe(true);
		expect(spamVerdict(parsed).junk).toBe(true);
		expect(parsed.parts.length).toBe(3);
	});

	it("Email/get answers a cut parse from the message", async () => {
		await inAccount("r11-get-truncated", async (store, ctx) => {
			const raw = manyAttachments(300);
			const { id } = await addEmail(store, raw);
			const stored = parseEmail(raw);
			expect(stored.truncated).toBe(true);
			expect(stored.attachments.length).toBeLessThan(300);
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["attachments", "bodyValues", "textBody", "to"],
				fetchTextBodyValues: true,
			});
			const got = (r.list as Args[])[0] as Args;
			expect(got.attachments).toHaveLength(300);
			expect(got.to).toEqual([{ name: null, email: "ann@example.com" }]);
			const text = (got.textBody as { partId: string }[])[0]?.partId as string;
			expect((got.bodyValues as Record<string, { value: string }>)[text]?.value).toContain(
				"See attached.",
			);
		});
	});
});

describe("Codex P2: clipped fields and From counts", () => {
	it("a clipped value is read from the message", async () => {
		await inAccount("r11-clipped", async (store, ctx) => {
			const long = Array.from({ length: 300 }, () => "w".repeat(70)).join("\r\n ");
			const raw = enc(`From: a@example.com\r\nX-Long: ${long}\r\n\r\nbody\r\n`);
			const parsed = parseEmail(raw);
			expect(parsed.headersTruncated).toBe(true);
			const { id } = await addEmail(store, raw);
			const r = await emailGet(ctx, { ids: [id], properties: ["header:X-Long:asText"] });
			expect((r.list as Args[])[0]?.["header:X-Long:asText"]).toHaveLength(300 * 70 + 299);
		});
	});

	it("one From and 505 other fields is one From; a legacy cut list fails closed", () => {
		const lines = ["From: alex@household.test"];
		for (let i = 0; i < 505; i++) lines.push(`X-H${i}: v`);
		const parsed = parseEmail(enc(`${lines.join("\r\n")}\r\n\r\nx\r\n`));
		expect(parsed.headersTruncated).toBe(true);
		expect(singleFrom(parsed)).toBe("alex@household.test");
		expect(fromError(parsed, ["alex@household.test"])).toBeNull();
		const legacy = { ...parsed, fromCount: undefined } as unknown as ParsedEmail;
		expect(singleFrom(legacy)).toBeNull();
		const older = {
			...parsed,
			fromCount: undefined,
			headersTruncated: undefined,
		} as unknown as ParsedEmail;
		expect(singleFrom(older)).toBeNull();
		expect("error" in authenticatedFrom(legacy)).toBe(true);
	});
});

describe("agy P1-3: bodyStructure with repeated subParts", () => {
	it("answers once per part", async () => {
		await inAccount("r11-subparts", async (store, ctx) => {
			let body = "leaf";
			for (let i = 0; i < 15; i++)
				body = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${body}\r\n--b${i}--\r\n`;
			const raw = enc(`From: a@example.com\r\n${body}`);
			const { id } = await addEmail(store, raw);
			const started = Date.now();
			const r = await emailGet(ctx, {
				ids: [id],
				properties: ["bodyStructure"],
				bodyProperties: [...Array(20).fill("subParts"), "type"],
			});
			expect(Date.now() - started).toBeLessThan(2000);
			let node = (r.list as Args[])[0]?.bodyStructure as Args;
			let depth = 0;
			while (Array.isArray(node.subParts) && node.subParts.length) {
				expect(node.subParts).toHaveLength(1);
				node = node.subParts[0] as Args;
				depth++;
			}
			expect(depth).toBe(15);
		});
	});
});

describe("Codex P2 / agy P2-8: Email/get budgets", () => {
	it("charges stored parses read for header properties", async () => {
		await inAccount("r11-get-budget", async (store, ctx) => {
			const raw = enc("From: a@example.com\r\nSubject: s\r\n\r\nx\r\n");
			const base = parseEmail(raw);
			const parsed = {
				...base,
				references: Array.from({ length: 2500 }, (_, i) => `${"r".repeat(90)}${i}@x`),
			};
			const ids: string[] = [];
			for (let i = 0; i < 70; i++) ids.push((await addEmail(store, raw, parsed)).id);
			expect(await rejects(emailGet(ctx, { ids, properties: ["subject"] }))).toBe(
				"requestTooLarge",
			);
			// The first message is always answered.
			const one = await emailGet(ctx, { ids: ids.slice(0, 1), properties: ["subject"] });
			expect(one.list).toHaveLength(1);
		});
	});
});

describe("agy P2-9, Codex P3: header parsing", () => {
	it("a message that starts with a blank line has no header fields", () => {
		expect(rawHeaders(enc("\r\nFrom: a@example.com\r\n\r\nx"))).toEqual([]);
		expect(rawHeaders(enc("\nFrom: a@example.com\n\nx"))).toEqual([]);
		expect(rawHeaders(enc("From: a@example.com\r\n\r\nX-Not: header\r\n"))).toEqual([
			["From", "a@example.com"],
		]);
	});

	it("keeps parentheses inside quoted strings and ignores brackets in comments", () => {
		expect(groupedAddressesOf('"Sales (Europe)": a@example.com;')[0]?.name).toBe("Sales (Europe)");
		expect(groupedAddressesOf('"Ann (Engineering)" <ann@example.com>')[0]?.addresses).toEqual([
			{ name: "Ann (Engineering)", email: "ann@example.com" },
		]);
		expect(groupedAddressesOf("Ann (a>b) <ann@example.com>")[0]?.addresses).toEqual([
			{ name: "Ann", email: "ann@example.com" },
		]);
		expect(groupedAddressesOf("ann@example.com (Ann <x>)")[0]?.addresses).toEqual([
			{ name: null, email: "ann@example.com" },
		]);
	});
});

describe("Codex P2 / agy P3-2: collation", () => {
	it("is honored for Mailbox/query and refused where it can't be", async () => {
		const object = "r11-collation";
		await setup(object);
		const r = await jmap(object, [
			["Mailbox/set", { accountId: "alex", create: { a: { name: "Ä" }, b: { name: "b" } } }, "c"],
			[
				"Mailbox/query",
				{
					accountId: "alex",
					filter: { hasAnyRole: false },
					sort: [{ property: "name", collation: "i;ascii-casemap" }],
				},
				"ascii",
			],
			[
				"Mailbox/query",
				{
					accountId: "alex",
					filter: { hasAnyRole: false },
					sort: [{ property: "name", collation: "i;unicode-casemap" }],
				},
				"unicode",
			],
			[
				"Email/query",
				{ accountId: "alex", sort: [{ property: "subject", collation: "i;unicode-casemap" }] },
				"eu",
			],
			[
				"Email/query",
				{ accountId: "alex", sort: [{ property: "subject", collation: "i;ascii-casemap" }] },
				"ea",
			],
			[
				"Email/query",
				{ accountId: "alex", sort: [{ property: "receivedAt", collation: "i;bogus" }] },
				"eb",
			],
			[
				"SpamRule/query",
				{ accountId: "alex", sort: [{ property: "created", collation: "i;bogus" }] },
				"sb",
			],
		]);
		const created = pick(r, "c").created as Record<string, { id: string }>;
		const a = created.a?.id;
		const b = created.b?.id;
		expect(pick(r, "ascii").ids).toEqual([b, a]);
		// i;unicode-casemap isn't advertised, so it is refused like any other unknown collation.
		expect(errorOf(r, "unicode")).toBe("unsupportedSort");
		expect(errorOf(r, "eu")).toBe("unsupportedSort");
		expect(pick(r, "ea").ids).toEqual([]);
		expect(errorOf(r, "eb")).toBe("unsupportedSort");
		expect(errorOf(r, "sb")).toBe("unsupportedSort");
	});
});

describe("Codex P2 / agy P3-6: $junk and $notjunk", () => {
	it("refuses both on create and import, and repairs a stored pair", async () => {
		const object = "r11-junk-pair";
		const { inbox } = await setup(object);
		const both = { $junk: true, $notjunk: true };
		const raw = enc("From: a@example.com\r\nSubject: s\r\n\r\nx\r\n");
		const blobId = await writeBlob(env.BLOBS, raw);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
		const r = await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					create: {
						c: {
							mailboxIds: { [inbox]: true },
							keywords: both,
							from: [{ email: "a@example.com" }],
						},
					},
				},
				"s",
			],
			[
				"Email/import",
				{
					accountId: "alex",
					emails: { i: { blobId, mailboxIds: { [inbox]: true }, keywords: both } },
				},
				"i",
			],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).c?.properties).toEqual(["keywords"]);
		expect((pick(r, "i").notCreated as Record<string, Args>).i?.properties).toEqual(["keywords"]);
		const id = await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			return store.tx(() =>
				insertEmail(store, {
					blobId,
					receiptId: null,
					parsed: parseEmail(raw),
					receivedAt: Date.now(),
					mailboxIds: [inbox],
					keywords: ["$junk", "$notjunk"],
				}),
			);
		});
		const u = await jmap(object, [
			["Email/set", { accountId: "alex", update: { [id]: { "keywords/$seen": true } } }, "u"],
		]);
		expect((pick(u, "u").updated as Record<string, Args>)[id]?.keywords).toEqual({
			$junk: true,
			$seen: true,
		});
	});
});

describe("Codex P2 / agy P3-3: part blob ids", () => {
	it("bounds part ids and accepts an email's own legacy part id only", async () => {
		expect(splitPartBlobId("babc_4294967295")).toEqual({ base: "babc", partId: 4294967295 });
		expect(splitPartBlobId("babc_4294967298")).toBeNull();
		expect(splitPartBlobId("babc_02")).toBeNull();
		await inAccount("r11-legacy-part", async (store) => {
			// Part 2 is a one-part message, so it holds id 3 (its root); part 4 is the next part.
			const inner = "From: a@example.com\r\n\r\nx\r\n";
			const base = await writeBlob(
				env.BLOBS,
				enc(
					`From: o@example.com\r\nContent-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: text/plain\r\n\r\nsee\r\n--o\r\nContent-Type: message/rfc822\r\n\r\n${inner}--o\r\nContent-Type: text/plain\r\n\r\nnext\r\n--o--\r\n`,
				),
			);
			store.tx(() =>
				insertEmail(store, {
					blobId: `${base}_2`,
					receiptId: null,
					parsed: parseEmail(enc(inner)),
					receivedAt: Date.now(),
					mailboxIds: [],
					keywords: [],
				}),
			);
			const known = (id: string) => knownBlob(store, env.BLOBS, id);
			expect(await known(`${base}_2`)).toBe(true);
			expect(await known(base)).toBe(false);
			// _3 is that email's own only part (emailPartBlobId); _4 is nothing of it.
			expect(await known(`${base}_3`)).toBe(true);
			expect(await known(`${base}_4`)).toBe(false);
			expect(await known(`${base}_1`)).toBe(false);
		});
	});
});

describe("agy P2-10, agy P3-1: query paging", () => {
	it("TrackingEvent/query pages like other queries; EmailSubmission/query checks every key", async () => {
		const object = "r11-paging";
		await setup(object);
		const r = await jmap(object, [
			["TrackingEvent/query", { accountId: "alex", position: -1 }, "t"],
			["TrackingEvent/query", { accountId: "alex", anchor: "nope" }, "ta"],
			["EmailSubmission/query", { accountId: "alex", filter: { bogus: null } }, "q"],
		]);
		expect(pick(r, "t").ids).toEqual([]);
		expect(errorOf(r, "ta")).toBe("anchorNotFound");
		expect(errorOf(r, "q")).toBe("unsupportedFilter");
	});

	it("sortAsTree puts a mailbox after its nearest listed ancestor; total only on request", async () => {
		const object = "r11-tree";
		await setup(object);
		const r = await jmap(object, [
			[
				"Mailbox/set",
				{
					accountId: "alex",
					create: {
						a: { name: "A", sortOrder: 50 },
						b: { name: "B", parentId: "#a", sortOrder: 50, isSubscribed: false },
						c: { name: "C", parentId: "#b", sortOrder: 70 },
						d: { name: "D", sortOrder: 60 },
					},
				},
				"c",
			],
			[
				"Mailbox/query",
				{ accountId: "alex", filter: { isSubscribed: true }, sortAsTree: true },
				"q",
			],
			["Mailbox/query", { accountId: "alex", calculateTotal: true }, "t"],
		]);
		const created = pick(r, "c").created as Record<string, { id: string }>;
		const ids = pick(r, "q").ids as string[];
		expect(ids.indexOf(created.c?.id as string)).toBe(ids.indexOf(created.a?.id as string) + 1);
		expect(ids.indexOf(created.d?.id as string)).toBe(ids.indexOf(created.c?.id as string) + 1);
		expect("total" in pick(r, "q")).toBe(false);
		expect(pick(r, "t").total).toBe((pick(r, "t").ids as string[]).length);
	});
});

describe("agy P3-6: receivedAt", () => {
	it("a value that isn't a date is refused, not replaced by now", async () => {
		const object = "r11-received-at";
		const { inbox } = await setup(object);
		const raw = enc("From: a@example.com\r\nSubject: s\r\n\r\nx\r\n");
		const blobId = await writeBlob(env.BLOBS, raw);
		await namedStub(env, object).registerUpload(blobId, "message/rfc822", raw.length);
		const r = await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					create: {
						c: {
							mailboxIds: { [inbox]: true },
							from: [{ email: "a@example.com" }],
							receivedAt: "yesterday",
						},
					},
				},
				"s",
			],
			[
				"Email/import",
				{
					accountId: "alex",
					emails: {
						bad: { blobId, mailboxIds: { [inbox]: true }, receivedAt: "Dec 1 2026" },
						good: { blobId, mailboxIds: { [inbox]: true }, receivedAt: "2026-12-01T10:00:00Z" },
					},
				},
				"i",
			],
			[
				"Email/get",
				{ accountId: "alex", ids: ["#i/created/good/id"], properties: ["receivedAt"] },
				"g",
			],
		]);
		expect((pick(r, "s").notCreated as Record<string, Args>).c?.properties).toEqual(["receivedAt"]);
		expect((pick(r, "i").notCreated as Record<string, Args>).bad?.properties).toEqual([
			"receivedAt",
		]);
		expect(Object.keys(pick(r, "i").created as Args)).toEqual(["good"]);
	});
});

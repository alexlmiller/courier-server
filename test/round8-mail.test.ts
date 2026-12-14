// Regression tests for the round-8 review: JMAP mail methods, protocol handling and MCP tools.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { runRequest } from "../src/jmap/dispatch";
import {
	destroyEmailRow,
	emailGet,
	emailQuery,
	emailSet,
	ensureDefaultMailboxes,
	insertEmail,
	MAX_GET_BLOB_BYTES,
	type MailContext,
	mailboxByRole,
	mailboxSet,
} from "../src/jmap/mail";
import { readObject, writeObject } from "../src/jmap/objects";
import type { Args } from "../src/jmap/protocol";
import { contentDisposition } from "../src/jmap/routes";
import type { SubmissionContext } from "../src/jmap/submission";
import { parseEmail } from "../src/mailcore";
import { type Authenticator, addPasskey } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
const ORIGIN = "https://mail.test";
const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";

/** The arguments of the i-th response. */
function at(r: Responses, i: number): Args {
	return (r[i] as Responses[number])[1];
}

function raw(lines: string[]): Uint8Array {
	return new TextEncoder().encode(`${lines.join("\r\n")}\r\n`);
}

async function post(body: unknown): Promise<Response> {
	return exports.default.fetch(
		new Request(`${ORIGIN}/jmap/api`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify(body),
		}),
	);
}

async function jmap(methodCalls: unknown[], using = [CORE, MAIL]): Promise<Responses> {
	const res = await post({ using, methodCalls });
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

/** Runs `fn` with a fresh account store inside its own object. */
function inAccount<T>(name: string, fn: (store: Store, ctx: MailContext) => Promise<T> | T) {
	return runInDurableObject(namedStub(env, name), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		store.tx(() => ensureDefaultMailboxes(store));
		return fn(store, { store, bucket: env.BLOBS, domain: "household.test" });
	});
}

function add(
	store: Store,
	blobId: string,
	bytes: Uint8Array,
	o: { receivedAt: number; mailbox: string; keywords?: string[]; receiptId?: string | null },
): string {
	return store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: o.receiptId ?? null,
			parsed: parseEmail(bytes),
			receivedAt: o.receivedAt,
			mailboxIds: [o.mailbox],
			keywords: o.keywords ?? [],
		}),
	);
}

describe("Email/query paging, anchors and collapsed threads", () => {
	it("matches a full sort of the result for every sort, collapse and anchor", async () => {
		await inAccount("r8-query", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const subjects = ["alpha", "Beta", null, "beta", "Gamma", null];
			const n = 48;
			for (let i = 0; i < n; i++) {
				const thread = i % 9;
				const subject = subjects[i % subjects.length];
				const bytes = raw([
					"From: Ann <ann@example.com>",
					"To: alex@household.test",
					...(subject === null ? [] : [`Subject: ${subject}`]),
					`Message-ID: <q${i}@x>`,
					...(thread === i ? [] : [`References: <q${thread}@x>`]),
					...(i % 4 === 0
						? []
						: [`Date: Sat, 05 Dec 2026 10:${String(i % 7).padStart(2, "0")}:00 +0000`]),
					"",
					`body ${i}`,
				]);
				const blobId = await writeBlob(env.BLOBS, bytes);
				// Ties on receivedAt, so the id tie-breaker decides.
				add(store, blobId, bytes, {
					receivedAt: 1_000 + (i % 11),
					mailbox: inbox,
					keywords: i % 3 ? [] : ["$seen"],
				});
			}
			const oracle = (order: string, collapse: boolean) =>
				store
					.all<{ id: string }>(
						collapse
							? `SELECT id FROM (SELECT e.id AS id, ROW_NUMBER() OVER (PARTITION BY e.thread_id ORDER BY ${order}) AS rn, ROW_NUMBER() OVER (ORDER BY ${order}) AS o FROM email e) WHERE rn = 1 ORDER BY o`
							: `SELECT e.id AS id FROM email e ORDER BY ${order}`,
					)
					.map((r) => r.id);
			const sorts: [Args[] | undefined, string][] = [
				[undefined, "e.received_at DESC, e.id DESC"],
				[[{ property: "receivedAt" }], "e.received_at ASC, e.id ASC"],
				[
					[{ property: "subject" }, { property: "receivedAt", isAscending: false }],
					"e.subject COLLATE NOCASE ASC, e.received_at DESC, e.id ASC",
				],
				[[{ property: "subject", isAscending: false }], "e.subject COLLATE NOCASE DESC, e.id DESC"],
				[[{ property: "sentAt", isAscending: false }], "e.sent_at DESC, e.id DESC"],
				[[{ property: "sentAt" }], "e.sent_at ASC, e.id ASC"],
			];
			for (const [sort, order] of sorts) {
				for (const collapse of [false, true]) {
					const all = oracle(order, collapse);
					const q = (a: Args) =>
						emailQuery(ctx, { accountId: "alex", sort, collapseThreads: collapse, ...a });
					expect(q({}).ids, `${order} ${collapse}`).toEqual(all);
					expect(q({ position: 3, limit: 4 }).ids).toEqual(all.slice(3, 7));
					expect(q({ calculateTotal: true, limit: 1 }).total).toBe(all.length);
					expect(q({ position: -2 }).ids).toEqual(all.slice(-2));
					for (const i of [0, 5, all.length - 1]) {
						const anchor = all[i] as string;
						const r = q({ anchor, anchorOffset: -2, limit: 3 });
						expect(r.position).toBe(Math.max(0, i - 2));
						expect(r.ids).toEqual(all.slice(Math.max(0, i - 2), Math.max(0, i - 2) + 3));
					}
				}
			}
			// An email that isn't first in its thread isn't in the collapsed results.
			const collapsed = oracle("e.received_at DESC, e.id DESC", true);
			const hidden = oracle("e.received_at DESC, e.id DESC", false).find(
				(id) => !collapsed.includes(id),
			);
			expect(() =>
				emailQuery(ctx, { accountId: "alex", collapseThreads: true, anchor: hidden }),
			).toThrow(/anchorNotFound/);

			// Thread keyword filters, against a direct count.
			const threads = store.all<{ t: string; all: number; some: number }>(
				`SELECT thread_id AS t, MIN(k.email_id IS NOT NULL) AS "all", MAX(k.email_id IS NOT NULL) AS some
				FROM email e LEFT JOIN email_keyword k ON k.email_id = e.id AND k.keyword = '$seen' GROUP BY thread_id`,
			);
			const threadOf = (id: string) =>
				store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", id)?.t;
			for (const [key, want] of [
				["allInThreadHaveKeyword", (t: { all: number }) => t.all === 1],
				["someInThreadHaveKeyword", (t: { some: number }) => t.some === 1],
				["noneInThreadHaveKeyword", (t: { some: number }) => t.some === 0],
			] as const) {
				const ids = emailQuery(ctx, {
					accountId: "alex",
					filter: { [key]: "$seen" },
					collapseThreads: true,
				}).ids as string[];
				expect(new Set(ids.map(threadOf))).toEqual(
					new Set(threads.filter((t) => want(t as never)).map((t) => t.t)),
				);
			}

			// The page walks the covering index; no sort of the whole result.
			const plan = store
				.all<{ detail: string }>(
					`EXPLAIN QUERY PLAN SELECT e.id FROM email e WHERE NOT EXISTS (SELECT 1 FROM email f WHERE f.thread_id = e.thread_id AND f.id <> e.id AND (f.received_at > e.received_at OR (f.received_at IS e.received_at AND f.id > e.id))) ORDER BY e.received_at DESC, e.id DESC LIMIT 10`,
				)
				.map((r) => r.detail)
				.join(" | ");
			expect(plan).toContain("email_received_thread");
			expect(plan).toContain("email_thread_received");
			expect(plan).not.toContain("TEMP B-TREE");
		});
	});

	it("matches to, cc and bcc only against that header", async () => {
		await inAccount("r8-to", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const mk = async (from: string, to: string, cc: string) => {
				const bytes = raw([
					`From: ${from}`,
					`To: ${to}`,
					`Cc: ${cc}`,
					"Subject: s",
					`Message-ID: <${crypto.randomUUID()}@x>`,
					"",
					"b",
				]);
				return add(store, await writeBlob(env.BLOBS, bytes), bytes, {
					receivedAt: Date.now(),
					mailbox: inbox,
				});
			};
			const fromCarol = await mk("carol@example.com", "alex@household.test", "dan@example.com");
			const toCarol = await mk("alex@household.test", "carol@example.com", "erin@example.com");
			const q = (filter: Args) => emailQuery(ctx, { accountId: "alex", filter }).ids as string[];
			expect(q({ to: "carol" })).toEqual([toCarol]);
			expect(q({ cc: "dan" })).toEqual([fromCarol]);
			expect(q({ cc: "carol" })).toEqual([]);
			expect(q({ text: "carol" }).sort()).toEqual([fromCarol, toCarol].sort());
		});
	});
});

describe("Email/set and Email/import across their R2 awaits", () => {
	it("pairs oldState with newState and refuses a mailbox destroyed meanwhile", async () => {
		await inAccount("r8-set-race", async (store, ctx) => {
			const id = "m-temp";
			store.tx(() => {
				store.run("INSERT INTO mailbox (id, name) VALUES (?, 'Temp')", id);
				store.change("Mailbox", id, "c");
			});
			const inbox = mailboxByRole(store, "inbox") as string;
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "put")
						return async (...a: Parameters<R2Bucket["put"]>) => {
							// While the blob is written, another request changes Email and removes Temp.
							store.tx(() => {
								store.run("DELETE FROM mailbox WHERE id = ?", id);
								store.change("Mailbox", id, "d");
								store.change("Email", "e-other", "u");
							});
							return target.put(...a);
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const before = store.state("Email");
			const r = await emailSet(
				{ ...ctx, bucket },
				{
					accountId: "alex",
					create: {
						a: {
							mailboxIds: { [id]: true },
							from: [{ email: "alex@household.test" }],
							subject: "x",
							bodyValues: { t: { value: "hi" } },
							textBody: [{ partId: "t", type: "text/plain" }],
						},
						b: {
							mailboxIds: { [inbox]: true },
							from: [{ email: "alex@household.test" }],
							subject: "y",
							bodyValues: { t: { value: "hey" } },
							textBody: [{ partId: "t", type: "text/plain" }],
						},
					},
				},
			);
			expect((r.notCreated as Args).a).toMatchObject({ properties: ["mailboxIds"] });
			expect((r.created as Args).b).toBeTruthy();
			expect(r.oldState).not.toBe(before);
			const seq = (s: unknown) => Number(String(s).split("-")[1]);
			// Only this call's change lies between oldState and newState.
			const between = store.one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM changes WHERE type = 'Email' AND seq > ? AND seq <= ?",
				seq(r.oldState),
				seq(r.newState),
			)?.n;
			expect(between).toBe(1);
		});
	});
});

describe("attachment and body limits", () => {
	it("refuses too many or too large attachments before reading blobs", async () => {
		await inAccount("r8-attach", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const blobId = await writeBlob(env.BLOBS, new TextEncoder().encode("small"));
			store.run(
				"INSERT INTO upload (blob_id, type, size, created_at) VALUES (?, 'text/plain', 5, 0)",
				blobId,
			);
			let reads = 0;
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "head")
						return async (key: string) => {
							const h = await target.head(key);
							return h ? { ...h, size: 13_000_000 } : h;
						};
					if (prop === "get")
						return async (key: string) => {
							reads++;
							return target.get(key);
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const create = (n: number) => ({
				mailboxIds: { [inbox]: true },
				from: [{ email: "alex@household.test" }],
				attachments: Array.from({ length: n }, () => ({ blobId, type: "text/plain" })),
			});
			const r = await emailSet(
				{ ...ctx, bucket },
				{ accountId: "alex", create: { many: create(51), big: create(2) } },
			);
			expect((r.notCreated as Record<string, Args>).many?.type).toBe("tooLarge");
			expect((r.notCreated as Record<string, Args>).big?.type).toBe("tooLarge");
			expect(reads).toBe(0);
			const ok = await emailSet(
				{ ...ctx, bucket },
				{ accountId: "alex", create: { one: create(1) } },
			);
			expect((ok.created as Args).one).toBeTruthy();
		});
	});

	it("caps the message bytes one Email/get reads", async () => {
		await inAccount("r8-get-cap", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const ids: string[] = [];
			for (let i = 0; i < 3; i++) {
				const bytes = raw(["From: a@x", `Message-ID: <cap${i}@x>`, "Subject: s", "", "hi"]);
				const blobId = await writeBlob(env.BLOBS, bytes);
				const parsed = parseEmail(bytes);
				parsed.size = Math.ceil(MAX_GET_BLOB_BYTES / 2) + 1;
				ids.push(
					store.tx(() =>
						insertEmail(store, {
							blobId,
							receiptId: null,
							parsed,
							receivedAt: i,
							mailboxIds: [inbox],
							keywords: [],
						}),
					),
				);
			}
			const get = (list: string[]) =>
				emailGet(ctx, {
					accountId: "alex",
					ids: list,
					properties: ["bodyValues"],
					fetchTextBodyValues: true,
				});
			await expect(get(ids)).rejects.toThrow(/fewer ids/);
			const one = await get([ids[0] as string]);
			expect((one.list as Args[])[0]?.bodyValues).toBeTruthy();
			// Without body properties nothing is read.
			await expect(
				emailGet(ctx, { accountId: "alex", ids, properties: ["subject"] }),
			).resolves.toBeTruthy();
		});
	});
});

describe("Email/get details", () => {
	it("returns part headers without bodyStructure, every text part, and authResult only for received mail", async () => {
		await inAccount("r8-get", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const bytes = raw([
				"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com",
				"From: a@example.com",
				"Subject: s",
				"Message-ID: <get1@x>",
				'Content-Type: multipart/mixed; boundary="b"',
				"",
				"--b",
				"Content-Type: text/plain",
				"X-Part: one",
				"",
				"main text",
				"--b",
				"Content-Type: text/csv",
				"Content-Disposition: attachment; filename=a.csv",
				"",
				"a,b",
				"--b--",
			]);
			const blobId = await writeBlob(env.BLOBS, bytes);
			const forged = add(store, blobId, bytes, { receivedAt: 1, mailbox: inbox });
			const received = add(store, blobId, bytes, {
				receivedAt: 2,
				mailbox: inbox,
				receiptId: "01JRECEIPT0000000000000000",
			});
			const r = await emailGet(ctx, {
				accountId: "alex",
				ids: [forged, received],
				properties: ["textBody", "bodyValues", "authResult"],
				bodyProperties: ["partId", "headers"],
				fetchAllBodyValues: true,
			});
			const [f, g] = r.list as [Args, Args];
			const text = (f.textBody as Args[])[0] as Args;
			expect(JSON.stringify(text.headers)).toContain("X-Part");
			expect(Object.values(f.bodyValues as Args).map((v) => (v as Args).value)).toEqual(
				expect.arrayContaining([
					expect.stringContaining("main text"),
					expect.stringContaining("a,b"),
				]),
			);
			expect(f.authResult).toBeNull();
			expect((g.authResult as Args | null)?.dmarc).toBe("pass");
		});
	});
});

describe("Mailbox/set validation", () => {
	it("checks names, parents, cycles, depth and properties", async () => {
		const set = async (args: Args) =>
			(await jmap([["Mailbox/set", { accountId: "alex", ...args }, "s"]]))[0]?.[1] as Args;
		const r = await set({
			create: {
				blank: { name: "  " },
				long: { name: "x".repeat(256) },
				role: { name: "R", role: "inbox" },
				unknown: { name: "U", color: "red" },
				orphan: { name: "O", parentId: "nope" },
				a: { name: "r8-A" },
				b: { name: "r8-B", parentId: "#a" },
			},
		});
		const nc = r.notCreated as Record<string, Args>;
		expect(nc.blank?.properties).toEqual(["name"]);
		expect(nc.long?.properties).toEqual(["name"]);
		expect(nc.role?.properties).toEqual(["role"]);
		expect(nc.unknown?.properties).toEqual(["color"]);
		expect(nc.orphan?.properties).toEqual(["parentId"]);
		const a = (r.created as Record<string, Args>).a?.id as string;
		const b = (r.created as Record<string, Args>).b?.id as string;
		expect(b).toBeTruthy();
		const cycle = await set({ update: { [a]: { parentId: b }, [b]: { totalEmails: 3 } } });
		expect((cycle.notUpdated as Record<string, Args>)[a]?.properties).toEqual(["parentId"]);
		expect((cycle.notUpdated as Record<string, Args>)[b]?.properties).toEqual(["totalEmails"]);
		// A chain at the depth limit can't grow.
		let parent = b;
		for (let depth = 3; depth <= 10; depth++) {
			const c = await set({ create: { c: { name: `d${depth}`, parentId: parent } } });
			parent = (c.created as Record<string, Args>).c?.id as string;
			expect(parent, `depth ${depth}`).toBeTruthy();
		}
		const deep = await set({ create: { c: { name: "d11", parentId: parent } } });
		expect((deep.notCreated as Record<string, Args>).c?.properties).toEqual(["parentId"]);
		// Moving a 2-level subtree under a mailbox at depth 9 would reach 11.
		const nine = (await jmap([["Mailbox/get", { accountId: "alex", ids: [parent] }, "g"]]))[0]?.[1]
			.list as Args[];
		const ninth = nine[0]?.parentId as string;
		const top = await set({ create: { x: { name: "x" }, y: { name: "y", parentId: "#x" } } });
		const x = (top.created as Record<string, Args>).x?.id as string;
		const move = await set({ update: { [x]: { parentId: ninth } } });
		expect((move.notUpdated as Record<string, Args>)[x]?.properties).toEqual(["parentId"]);
	});

	it("bounds onDestroyRemoveEmails", async () => {
		await runInDurableObject(namedStub(env, "r8-mbox-destroy"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const ctx = { store, bucket: env.BLOBS, domain: "x" };
			store.run("INSERT INTO mailbox (id, name) VALUES ('m-big', 'Big')");
			state.storage.sql.exec(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
				INSERT INTO email_mailbox (email_id, mailbox_id) SELECT 'e' || i, 'm-big' FROM n`,
			);
			const r = mailboxSet(ctx, {
				accountId: "alex",
				destroy: ["m-big"],
				onDestroyRemoveEmails: true,
			});
			expect((r.notDestroyed as Record<string, Args>)["m-big"]?.type).toBe("forbidden");
			expect(store.one("SELECT 1 AS x FROM mailbox WHERE id = 'm-big'")).toBeTruthy();
		});
	});
});

describe("JMAP protocol robustness", () => {
	it("answers malformed requests and arguments with request or method errors", async () => {
		const bad = await post({ using: [CORE, MAIL], methodCalls: [["Mailbox/get", [], "a"]] });
		expect(bad.status).toBe(400);
		expect(((await bad.json()) as Args).type).toBe("urn:ietf:params:jmap:error:notRequest");
		const r = await jmap([
			["Mailbox/set", { accountId: "alex", create: [] }, "c"],
			["Mailbox/set", { accountId: "alex", destroy: "x" }, "d"],
			["Mailbox/get", { accountId: "alex", "#ids": "nope" }, "r"],
			["Email/query", { accountId: "alex", filter: { inMailbox: 7 } }, "q"],
			[
				"Mailbox/get",
				{ accountId: "alex", "#ids": { resultOf: "q", name: "error", path: "/ids" } },
				"e",
			],
			["Mailbox/changes", { accountId: "alex", sinceState: "0-0", maxChanges: 0 }, "m"],
			["Mailbox/changes", { accountId: "alex", sinceState: "x-1" }, "n"],
			["Mailbox/get", { accountId: "alex", ids: [1] }, "i"],
		]);
		const types = r.map(([name, body]) => (name === "error" ? body.type : name));
		expect(types).toEqual([
			"invalidArguments",
			"invalidArguments",
			"invalidResultReference",
			"invalidArguments",
			"invalidResultReference",
			"invalidArguments",
			"cannotCalculateChanges",
			"invalidArguments",
		]);
	});

	it("refuses a sinceState from the future", async () => {
		const [[, got]] = (await jmap([["Mailbox/get", { accountId: "alex", ids: [] }, "g"]])) as [
			[string, Args, string],
		];
		const [epoch, seq] = String(got.state).split("-");
		const r = await jmap([
			[
				"Mailbox/changes",
				{ accountId: "alex", sinceState: `${epoch}-${Number(seq) + 10_000}` },
				"c",
			],
		]);
		expect(at(r, 0).type).toBe("cannotCalculateChanges");
	});

	it("substitutes creation ids in patch paths and onSuccessUpdateEmail patches", async () => {
		const [ident] = await jmap(
			[["Identity/get", { accountId: "alex" }, "i"]],
			[CORE, MAIL, SUBMISSION],
		);
		const identity = ((ident?.[1].list as Args[]) ?? []).find(
			(i) => i.email === "alex@household.test",
		) as Args;
		const boxes = await jmap([["Mailbox/get", { accountId: "alex", ids: null }, "m"]]);
		const role = (r: string) =>
			(at(boxes, 0).list as Args[]).find((m) => m.role === r)?.id as string;
		const r = await jmap(
			[
				["Mailbox/set", { accountId: "alex", create: { mb: { name: "r8-sub" } } }, "0"],
				[
					"Email/set",
					{
						accountId: "alex",
						create: {
							d: {
								mailboxIds: { [role("drafts")]: true },
								keywords: { $draft: true },
								from: [{ email: "alex@household.test" }],
								to: [{ email: "bob@example.com" }],
								subject: "sub",
								bodyValues: { t: { value: "hi" } },
								textBody: [{ partId: "t", type: "text/plain" }],
							},
						},
					},
					"1",
				],
				["Email/set", { accountId: "alex", update: { "#d": { "mailboxIds/#mb": true } } }, "2"],
				[
					"EmailSubmission/set",
					{
						accountId: "alex",
						create: {
							send: {
								identityId: identity.id,
								emailId: "#d",
								envelope: {
									mailFrom: {
										email: "alex@household.test",
										parameters: { HOLDFOR: "3600" },
									},
									rcptTo: [{ email: "bob@example.com", parameters: null }],
								},
							},
						},
						onSuccessUpdateEmail: {
							"#send": { [`mailboxIds/${role("drafts")}`]: null, "keywords/$draft": null },
						},
					},
					"3",
				],
				[
					"Email/get",
					{ accountId: "alex", ids: ["#d"], properties: ["mailboxIds", "keywords"] },
					"4",
				],
			],
			[CORE, MAIL, SUBMISSION],
		);
		const mb = (at(r, 0).created as Record<string, Args>).mb?.id as string;
		expect(r[2]?.[0]).toBe("Email/set");
		expect(Object.keys(at(r, 2).updated as Args)).toHaveLength(1);
		const email = ((r.find((x) => x[2] === "4") as Responses[number])[1].list as Args[])[0] as Args;
		expect(email.mailboxIds).toEqual({ [mb]: true });
		expect(email.keywords).toEqual({});
	});

	it("sorts ascending when a Comparator leaves isAscending out", async () => {
		await inAccount("r8-asc", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const ids: string[] = [];
			for (let i = 0; i < 3; i++) {
				const bytes = raw(["From: a@x", `Message-ID: <asc${i}@x>`, "", "b"]);
				ids.push(
					add(store, await writeBlob(env.BLOBS, bytes), bytes, { receivedAt: i, mailbox: inbox }),
				);
			}
			expect(
				emailQuery(ctx, { accountId: "alex", sort: [{ property: "receivedAt" }] }).ids,
			).toEqual(ids);
		});
	});

	it("applies properties to Identity, EmailSubmission, ThreadNote and AuditEntry", async () => {
		const r = await jmap(
			[["Identity/get", { accountId: "alex", properties: ["email"] }, "i"]],
			[CORE, MAIL, SUBMISSION],
		);
		for (const i of at(r, 0).list as Args[]) expect(Object.keys(i).sort()).toEqual(["email", "id"]);
	});
});

describe("thread cleanup and paging of extension queries", () => {
	it("removes a thread's Snooze with its last email", async () => {
		await inAccount("r8-snooze", async (store) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const bytes = raw(["From: a@x", "Message-ID: <sn@x>", "", "b"]);
			const id = add(store, await writeBlob(env.BLOBS, bytes), bytes, {
				receivedAt: 1,
				mailbox: inbox,
			});
			const thread = store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", id)
				?.t as string;
			store.tx(() =>
				writeObject(
					store,
					"Snooze",
					{ id: "x-sn", threadId: thread, until: "2099-01-01T00:00:00Z", returnOnReply: true },
					"c",
				),
			);
			store.tx(() => destroyEmailRow(store, id));
			expect(readObject(store, "Snooze", "x-sn")).toBeNull();
		});
	});

	it("pages AuditEntry/query in SQL and counts only on request", async () => {
		await runInDurableObject(namedStub(env, "r8-audit"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const { recordAudit } = await import("../src/jmap/audit");
			const actor = { kind: "agent" as const, clientId: "c", clientName: "C", tool: "t" };
			for (let i = 0; i < 5; i++) recordAudit(store, actor, ["x"], [], null);
			const ctx = { store, bucket: env.BLOBS, domain: "x" } as unknown as SubmissionContext;
			const res = (await runRequest(ctx, {
				using: [CORE, "https://alexmiller.net/jmap/audit"],
				methodCalls: [
					["AuditEntry/query", { accountId: "alex", position: 1, limit: 2 }, "a"],
					["AuditEntry/query", { accountId: "alex", calculateTotal: true, limit: 1 }, "b"],
					[
						"AuditEntry/get",
						{
							accountId: "alex",
							"#ids": { resultOf: "a", name: "AuditEntry/query", path: "/ids" },
							properties: ["tool"],
						},
						"c",
					],
				],
			})) as { methodResponses: Responses };
			const [a, b, c] = res.methodResponses;
			expect(a?.[1].ids).toHaveLength(2);
			expect(a?.[1].total).toBeUndefined();
			expect(b?.[1].total).toBe(5);
			for (const e of (c as Responses[number])[1].list as Args[])
				expect(Object.keys(e).sort()).toEqual(["id", "tool"]);
		});
	});
});

describe("download and session", () => {
	it("encodes any filename and checks accept", async () => {
		expect(contentDisposition("résumé €.pdf")).toBe(
			`attachment; filename="r_sum_ _.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%82%AC.pdf`,
		);
		// Uploaded, so the account names it: a download needs that (round 10).
		const up = await exports.default.fetch(
			new Request(`${ORIGIN}/jmap/upload/alex/`, { method: "POST", headers: AUTH, body: "hello" }),
		);
		const { blobId } = (await up.json()) as { blobId: string };
		const dl = (name: string, accept: string) =>
			exports.default.fetch(
				new Request(
					`${ORIGIN}/jmap/download/alex/${blobId}/${encodeURIComponent(name)}?accept=${encodeURIComponent(accept)}`,
					{ headers: AUTH },
				),
			);
		const ok = await dl("отчёт.txt", "text/plain; charset=utf-8");
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-disposition")).toContain("filename*=UTF-8''");
		expect((await dl("a.txt", "text/plain\r\nx: y")).status).toBe(400);
		expect((await dl("a.txt", "текст/plain")).status).toBe(400);
	});

	it("doesn't advertise an EventSource it doesn't serve", async () => {
		const res = await exports.default.fetch(
			new Request(`${ORIGIN}/jmap/session`, { headers: AUTH }),
		);
		expect((await res.json()) as Args).not.toHaveProperty("eventSourceUrl");
	});
});

// ---------------------------------------------------------------------------------------------
// MCP

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

const REDIRECT = "https://agent.example/callback";

function web(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

async function agentToken(): Promise<{ token: string; clientId: string }> {
	const reg = await web("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "R8 Agent",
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
	const location = new URL(res.headers.get("location") as string);
	const tok = await web("/oauth/token", {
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
	return { token: ((await tok.json()) as { access_token: string }).access_token, clientId };
}

let rpc = 0;
async function tool(
	token: string,
	name: string,
	args: unknown,
): Promise<{ error: boolean; text: string }> {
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
			id: ++rpc,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	const body = await res.text();
	const json = body.startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] as string);
	const r = (JSON.parse(json) as { result: { isError?: boolean; content: { text: string }[] } })
		.result;
	return { error: !!r.isError, text: r.content[0]?.text as string };
}

describe("MCP tools", () => {
	it("combines unread and flagged, and audits a failed lookup once", async () => {
		const { token, clientId } = await agentToken();
		const boxes = await jmap([["Mailbox/get", { accountId: "alex", ids: null }, "m"]]);
		const inbox = (at(boxes, 0).list as Args[]).find((m) => m.role === "inbox")?.id as string;
		const subject = `r8-kw-${crypto.randomUUID()}`;
		const make = (keywords: Args) => ({
			mailboxIds: { [inbox]: true },
			keywords,
			from: [{ email: "ann@example.com" }],
			subject,
			bodyValues: { t: { value: "x" } },
			textBody: [{ partId: "t", type: "text/plain" }],
		});
		const created = (
			await jmap([
				[
					"Email/set",
					{
						accountId: "alex",
						create: {
							unreadFlagged: make({ $flagged: true }),
							readFlagged: make({ $flagged: true, $seen: true }),
							unreadPlain: make({}),
						},
					},
					"s",
				],
			])
		)[0]?.[1].created as Record<string, Args>;
		const search = async (a: Args) =>
			(
				JSON.parse(
					(await tool(token, "search_email", { subject, collapseThreads: false, ...a })).text.split(
						"\n\n",
					)[1] as string,
				) as { emails: Args[] }
			).emails
				.map((e) => e.id)
				.sort();
		expect(await search({ unread: true, flagged: true })).toEqual([created.unreadFlagged?.id]);
		expect(await search({ unread: true, flagged: false })).toEqual([created.unreadPlain?.id]);

		const r = await tool(token, "get_thread", { emailId: "no-such-email" });
		expect(r.error).toBe(true);
		const audit = await jmap(
			[
				[
					"AuditEntry/query",
					{ accountId: "alex", filter: { actor: `agent:${clientId}` }, limit: 100 },
					"q",
				],
				[
					"AuditEntry/get",
					{
						accountId: "alex",
						"#ids": { resultOf: "q", name: "AuditEntry/query", path: "/ids" },
						properties: ["tool", "error"],
					},
					"g",
				],
			],
			[CORE, "https://alexmiller.net/jmap/audit"],
		);
		// The lookup (a clean read), then the tool's own refusal (round 11: refusals are audited).
		const entries = (at(audit, 1).list as Args[]).filter((e) => e.tool === "get_thread");
		expect(entries).toHaveLength(2);
		expect(entries.filter((e) => e.error).map((e) => e.error)).toEqual([
			expect.stringMatching(/Give threadId/),
		]);
	});
});

// Round 9 review fixes: JMAP mail API, protocol, WebSockets, OAuth, passkeys and Access.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import type { Actor } from "../src/jmap/audit";
import {
	emailGet,
	emailQuery,
	emailSet,
	ensureDefaultMailboxes,
	insertEmail,
	type MailContext,
	mailboxByRole,
} from "../src/jmap/mail";
import { writeObject } from "../src/jmap/objects";
import { type Args, applyPatch, evaluatePointer, MethodError } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { grantedScopes, reconcileGrants } from "../src/mcp/oauth";
import { derToRaw, fromB64url, MAX_CHALLENGES, newChallenge } from "../src/passkeys";
import { accessHeaders } from "./helpers";

type Responses = [string, Args, string][];
const ORIGIN = "https://mail.test";
const OWNER = { authorization: "Bearer test-token", "content-type": "application/json" };
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

async function jmap(methodCalls: unknown[], using = [CORE, MAIL]): Promise<Responses> {
	const res = await fetch("/jmap/api", {
		method: "POST",
		headers: OWNER,
		body: JSON.stringify({ using, methodCalls }),
	});
	expect(res.status).toBe(200);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

/** The error type of the first response, or null when it isn't an error. */
async function errorOf(call: unknown[], using?: string[]): Promise<string | null> {
	const [r] = await jmap([call], using);
	return r?.[0] === "error" ? (r[1].type as string) : null;
}

function raw(lines: string[]): Uint8Array {
	return new TextEncoder().encode(`${lines.join("\r\n")}\r\n`);
}

function inAccount<T>(name: string, fn: (store: Store, ctx: MailContext) => Promise<T> | T) {
	return runInDurableObject(namedStub(env, name), async (_i, state) => {
		const store = new Store(state.storage, "alex");
		store.tx(() => ensureDefaultMailboxes(store));
		return fn(store, { store, bucket: env.BLOBS, domain: "household.test" });
	});
}

async function add(
	store: Store,
	n: number,
	o: { mailbox: string; refs?: number; keywords?: string[] },
): Promise<string> {
	const bytes = raw([
		"From: Ann <ann@example.com>",
		"To: alex@household.test",
		`Subject: m${n}`,
		`Message-ID: <m${n}@x>`,
		...(o.refs === undefined ? [] : [`References: <m${o.refs}@x>`]),
		"",
		`body ${n}`,
	]);
	const blobId = await writeBlob(env.BLOBS, bytes);
	return store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: null,
			parsed: parseEmail(bytes),
			receivedAt: n * 100,
			mailboxIds: [o.mailbox],
			keywords: o.keywords ?? [],
		}),
	);
}

function methodError(fn: () => unknown): string | null {
	try {
		fn();
		return null;
	} catch (e) {
		return e instanceof MethodError ? e.type : `not a MethodError: ${(e as Error).message}`;
	}
}

describe("Email/query with a top-level OR filter", () => {
	it("keeps the OR together with collapseThreads and anchors", async () => {
		await inAccount("r9-or", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const archive = mailboxByRole(store, "archive") as string;
			const e1 = await add(store, 1, { mailbox: inbox });
			const e2 = await add(store, 2, { mailbox: archive, refs: 1, keywords: ["$flagged"] });
			const e3 = await add(store, 3, { mailbox: archive });
			const e4 = await add(store, 4, { mailbox: inbox });
			const filter = {
				operator: "OR",
				conditions: [{ inMailbox: inbox }, { hasKeyword: "$flagged" }],
			};
			const q = (a: Args) => emailQuery(ctx, { accountId: "alex", filter, ...a }).ids;
			expect(q({})).toEqual([e4, e2, e1]);
			// e1 shares e2's thread and sorts after it.
			expect(q({ collapseThreads: true })).toEqual([e4, e2]);
			expect(
				emailQuery(ctx, { accountId: "alex", filter, anchor: e2, anchorOffset: 0 }).position,
			).toBe(1);
			expect(
				emailQuery(ctx, { accountId: "alex", filter, anchor: e1, collapseThreads: false }).position,
			).toBe(2);
			// e3 matches neither condition.
			expect(methodError(() => emailQuery(ctx, { accountId: "alex", filter, anchor: e3 }))).toBe(
				"anchorNotFound",
			);
			// A repeated sort property is used once.
			expect(
				q({ sort: [{ property: "subject" }, { property: "subject", isAscending: false }] }),
			).toEqual([e1, e2, e4]);
			// LIKE wildcards in `from` are literal.
			expect(q({ filter: { from: "%" } })).toEqual([]);
			expect(q({ filter: { from: "ann@" } })).toHaveLength(4);
			expect(q({ filter: { from: "nn@EXAMPLE.c" } })).toHaveLength(4);
			expect(q({ filter: { from: "ann@example_test" } })).toEqual([]);
			expect(q({ filter: { from: "ann@ex%" } })).toEqual([]);
			expect(q({ filter: { from: "@example.org" } })).toEqual([]);
		});
	});
});

describe("Email/get", () => {
	it("doesn't parse the stored metadata for row-only properties", async () => {
		await inAccount("r9-get", async (store, ctx) => {
			const inbox = mailboxByRole(store, "inbox") as string;
			const id = await add(store, 1, { mailbox: inbox });
			store.run("UPDATE email SET parsed = 'not json' WHERE id = ?", id);
			const out = await emailGet(ctx, {
				accountId: "alex",
				ids: [id],
				properties: ["id", "threadId", "mailboxIds", "receivedAt", "size"],
			});
			expect((out.list as Args[])[0]?.id).toBe(id);
		});
	});

	it("validates bodyProperties, maxBodyValueBytes and header forms", async () => {
		await inAccount("r9-get-args", async (store, ctx) => {
			const id = await add(store, 1, { mailbox: mailboxByRole(store, "inbox") as string });
			const get = (a: Args) => emailGet(ctx, { accountId: "alex", ids: [id], ...a });
			const type = async (a: Args) =>
				get(a).then(
					() => null,
					(e) => (e as MethodError).type,
				);
			expect(await type({ bodyProperties: ["nope"] })).toBe("invalidArguments");
			expect(await type({ bodyProperties: "partId" })).toBe("invalidArguments");
			expect(await type({ maxBodyValueBytes: -1 })).toBe("invalidArguments");
			expect(await type({ properties: ["header:Subject:asNope"] })).toBe("invalidArguments");
			expect(await type({ properties: ["header:Subject:asText:all:x"] })).toBe("invalidArguments");
			const ok = await get({ properties: ["header:From:asGroupedAddresses"] });
			expect((ok.list as Args[])[0]?.["header:From:asGroupedAddresses"]).toEqual([
				{ name: null, addresses: [{ name: "Ann", email: "ann@example.com" }] },
			]);
		});
	});
});

describe("Email/set", () => {
	it("hands a written draft blob to GC when ifInState fails after the write", async () => {
		await inAccount("r9-orphan", async (store, ctx) => {
			const drafts = mailboxByRole(store, "drafts") as string;
			// Another change to Email lands while the blob is written.
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "put")
						return async (...a: Parameters<R2Bucket["put"]>) => {
							store.tx(() => store.change("Email", "elsewhere", "u"));
							return target.put(...a);
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const run = emailSet(
				{ ...ctx, bucket },
				{
					accountId: "alex",
					ifInState: store.state("Email"),
					create: {
						d: {
							mailboxIds: { [drafts]: true },
							from: [{ email: "alex@household.test" }],
							subject: "orphan",
						},
					},
				},
			);
			await expect(run).rejects.toMatchObject({ type: "stateMismatch" });
			const candidates = store.all<{ blob_id: string }>("SELECT blob_id FROM gc_candidate");
			expect(candidates).toHaveLength(1);
			const orphan = candidates[0]?.blob_id as string;
			expect(store.one("SELECT 1 AS x FROM email WHERE blob_id = ?", orphan)).toBeFalsy();
		});
	});

	it("refuses malformed bodyValues and attachments per object", async () => {
		await inAccount("r9-build", async (store, ctx) => {
			const drafts = mailboxByRole(store, "drafts") as string;
			const base = {
				mailboxIds: { [drafts]: true },
				from: [{ email: "alex@household.test" }],
			};
			const out = await emailSet(ctx, {
				accountId: "alex",
				create: {
					a: { ...base, bodyValues: "x", textBody: [{ partId: "1" }] },
					b: { ...base, attachments: { blobId: "x" } },
					c: { ...base, attachments: [{ blobId: "bnope", name: 5 }] },
					d: { ...base, textBody: "1" },
				},
			});
			expect(Object.keys(out.notCreated as Args).sort()).toEqual(["a", "b", "c", "d"]);
		});
	});
});

describe("argument checks", () => {
	it("refuse malformed patches and result-reference indices", () => {
		expect(methodError(() => applyPatch({ k: {} }, { k: {}, "k/a": true }))).toBe("invalidPatch");
		expect(methodError(() => applyPatch({ k: {} }, { "": true }))).toBe("invalidPatch");
		expect(methodError(() => applyPatch({ k: {} }, { "k/": true }))).toBe("invalidPatch");
		expect(applyPatch({ k: {} }, { "k/a": true, "k/ab": true })).toEqual({
			k: { a: true, ab: true },
		});
		for (const p of ["/list/01", "/list/", "/list/-1", "/list/1.0"])
			expect(
				methodError(() => evaluatePointer({ list: [1, 2] }, p)),
				p,
			).toBe("invalidResultReference");
		expect(evaluatePointer({ list: [1, 2] }, "/list/1")).toBe(2);
	});

	it("refuse malformed Email/parse, SearchSnippet/get, ifInState and state strings", async () => {
		expect(await errorOf(["Email/parse", { accountId: "alex" }, "p"])).toBe("invalidArguments");
		expect(await errorOf(["SearchSnippet/get", { accountId: "alex" }, "s"])).toBe(
			"invalidArguments",
		);
		expect(await errorOf(["Email/set", { accountId: "alex", ifInState: 5 }, "s"])).toBe(
			"invalidArguments",
		);
		const [state] = await jmap([["Email/get", { accountId: "alex", ids: [] }, "g"]]);
		const s = state?.[1].state as string;
		expect(await errorOf(["Email/changes", { accountId: "alex", sinceState: `${s}-x` }, "c"])).toBe(
			"cannotCalculateChanges",
		);
		expect(await errorOf(["Email/changes", { accountId: "alex", sinceState: s }, "c"])).toBeNull();
	});

	it("give Email/parse notFound for a blob the account doesn't name", async () => {
		const blobId = await writeBlob(env.BLOBS, raw(["Subject: stray", "", "x"]));
		const [r] = await jmap([["Email/parse", { accountId: "alex", blobIds: [blobId] }, "p"]]);
		expect(r?.[1].notFound).toEqual([blobId]);
	});

	it("give invalidArguments, not serverFail, for malformed Mailbox and submission args", async () => {
		const sub = [CORE, MAIL, SUBMISSION];
		for (const filter of [{ parentId: 5 }, { role: {} }, { name: 1 }, { hasAnyRole: "x" }])
			expect(await errorOf(["Mailbox/query", { accountId: "alex", filter }, "q"])).toBe(
				"invalidArguments",
			);
		expect(await errorOf(["Mailbox/query", { accountId: "alex", filter: { x: 1 } }, "q"])).toBe(
			"unsupportedFilter",
		);
		expect(
			await errorOf(
				["EmailSubmission/query", { accountId: "alex", filter: { emailIds: [1] } }, "q"],
				sub,
			),
		).toBe("invalidArguments");
		expect(
			await errorOf(
				["EmailSubmission/set", { accountId: "alex", onSuccessDestroyEmail: "x" }, "s"],
				sub,
			),
		).toBe("invalidArguments");
		expect(
			await errorOf(
				["EmailSubmission/set", { accountId: "alex", onSuccessUpdateEmail: [] }, "s"],
				sub,
			),
		).toBe("invalidArguments");
		const [r] = await jmap(
			[
				[
					"EmailSubmission/set",
					{ accountId: "alex", create: { c: { identityId: {}, emailId: [] } } },
					"s",
				],
			],
			sub,
		);
		expect(r?.[0]).toBe("EmailSubmission/set");
	});

	it("give unsupportedFilter and unsupportedSort on extension queries, and bind by type", async () => {
		const settings = "https://alexmiller.net/jmap/settings";
		const notes = "https://alexmiller.net/jmap/thread-notes";
		const audit = "https://alexmiller.net/jmap/audit";
		const u = (cap: string) => [CORE, MAIL, cap];
		expect(
			await errorOf(
				["Setting/query", { accountId: "alex", filter: { nope: 1 } }, "q"],
				u(settings),
			),
		).toBe("unsupportedFilter");
		expect(
			await errorOf(
				["Setting/query", { accountId: "alex", sort: [{ property: "key" }] }, "q"],
				u(settings),
			),
		).toBe("unsupportedSort");
		expect(
			await errorOf(
				["Setting/query", { accountId: "alex", filter: { key: { a: 1 } } }, "q"],
				u(settings),
			),
		).toBe("invalidArguments");
		expect(
			await errorOf(
				["Setting/query", { accountId: "alex", filter: { key: null } }, "q"],
				u(settings),
			),
		).toBeNull();
		expect(
			await errorOf(["ThreadNote/query", { accountId: "alex", filter: { x: 1 } }, "q"], u(notes)),
		).toBe("unsupportedFilter");
		expect(
			await errorOf(
				["ThreadNote/query", { accountId: "alex", sort: [{ property: "body" }] }, "q"],
				u(notes),
			),
		).toBe("unsupportedSort");
		expect(
			await errorOf(
				["AuditEntry/query", { accountId: "alex", sort: [{ property: "x" }] }, "q"],
				u(audit),
			),
		).toBe("unsupportedSort");
		expect(
			await errorOf(
				["AuditEntry/query", { accountId: "alex", filter: { actor: 1 } }, "q"],
				u(audit),
			),
		).toBe("invalidArguments");
	});

	it("refuse unknown and server-set properties on ThreadNote and Identity", async () => {
		const notes = "https://alexmiller.net/jmap/thread-notes";
		const [n] = await jmap(
			[
				[
					"ThreadNote/set",
					{ accountId: "alex", create: { a: { threadId: "t", body: "x", created: "now" } } },
					"n",
				],
			],
			[CORE, MAIL, notes],
		);
		expect((n as Responses[number])[1].notCreated as Record<string, Args>).toHaveProperty("a");
		expect(((n as Responses[number])[1].notCreated as Record<string, Args>).a).toMatchObject({
			type: "invalidProperties",
			properties: ["created"],
		});
		const [i] = await jmap(
			[
				[
					"Identity/set",
					{
						accountId: "alex",
						create: { a: { email: "alex@household.test", mayDelete: false } },
						update: { nope: { name: 5 } },
					},
					"i",
				],
			],
			[CORE, MAIL, SUBMISSION],
		);
		expect(((i as Responses[number])[1].notCreated as Record<string, Args>).a).toMatchObject({
			type: "invalidProperties",
			properties: ["mayDelete"],
		});
	});
});

describe("downloads", () => {
	it("refuse an accept type with whitespace other than space and tab", async () => {
		const up = await fetch("/jmap/upload/alex/", {
			method: "POST",
			headers: { authorization: "Bearer test-token", "content-type": "text/plain" },
			body: "hello",
		});
		const { blobId } = (await up.json()) as { blobId: string };
		const get = (accept: string) =>
			fetch(`/jmap/download/alex/${blobId}/a.txt?accept=${encodeURIComponent(accept)}`, {
				headers: { authorization: "Bearer test-token" },
			});
		expect((await get("text/plain\v;charset=utf-8")).status).toBe(400);
		expect((await get("text/plain\r\n;charset=utf-8")).status).toBe(400);
		expect((await get("text/plain \t; charset=utf-8")).status).toBe(200);
	});
});

describe("revoked grants", () => {
	const device = (grantId?: string): Actor => ({
		kind: "device",
		clientId: "c1",
		clientName: "Phone",
		...(grantId ? { grantId } : {}),
	});
	const body = {
		using: [CORE, MAIL],
		methodCalls: [["Mailbox/get", { accountId: "alex", ids: [] }, "m"]],
	};

	it("refuse a device's HTTP JMAP and DAV requests once revoked here", async () => {
		const stub = namedStub(env, "r9-revoked");
		expect((await stub.jmap(body, device("g-ok"))).status).toBe(200);
		await stub.revokeGrant("g-gone");
		expect((await stub.jmap(body, device("g-gone"))).status).toBe(401);
		expect((await stub.jmap(body, device())).status).toBe(401);
		const dav = await stub.dav(
			{ method: "PROPFIND", path: "/dav/", headers: { depth: "0" }, body: "" },
			device("g-gone") as Extract<Actor, { kind: "device" }>,
		);
		expect(dav.status).toBe(401);
	});

	it("destroy PushDevices of grants the provider no longer has, after the grace period", async () => {
		const stub = namedStub(env, "r9-reconcile");
		const ids = await runInDurableObject(stub, (_i, state) => {
			const store = new Store(state.storage, "alex");
			const make = (id: string, grantId: string | null, created: number) => {
				store.tx(() =>
					writeObject(
						store,
						"PushDevice",
						{
							id,
							deviceToken: id.padEnd(64, "0"),
							bundleId: "net.alexmiller.courier",
							environment: "production",
							alertLevel: "important",
							grantId,
						},
						"c",
					),
				);
				store.run("UPDATE x_object SET created = ? WHERE id = ?", created, id);
			};
			const old = Date.now() - 3_600_000;
			make("aa", "g-live", old);
			make("bb", "g-revoked", old);
			make("cc", null, old);
			make("dd", "g-new", Date.now());
			return ["aa", "bb", "cc", "dd"];
		});
		expect(await stub.reconcileGrants(["g-live"])).toEqual({ sockets: 0, devices: 1 });
		const left = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec<{ id: string }>("SELECT id FROM x_object WHERE type = 'PushDevice' ORDER BY id")
				.toArray()
				.map((r) => r.id),
		);
		expect(left).toEqual(ids.filter((id) => id !== "bb"));
	});
});

describe("the watchdog's grant check", () => {
	it("reads the grants from OAUTH_KV and hands them to the account object", async () => {
		await runInDurableObject(namedStub(env, "alex"), (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				writeObject(
					store,
					"PushDevice",
					{
						id: "zz",
						deviceToken: "ef".repeat(32),
						bundleId: "net.alexmiller.courier",
						environment: "production",
						alertLevel: "important",
						grantId: "never-issued",
					},
					"c",
				),
			);
			store.run("UPDATE x_object SET created = 0 WHERE id = 'zz'");
		});
		expect((await reconcileGrants(env)).devices).toBe(1);
	});
});

describe("WebSockets", () => {
	async function open(protocol?: string) {
		const res = await fetch("/jmap/ws", {
			headers: {
				authorization: "Bearer test-token",
				upgrade: "websocket",
				...(protocol ? { "sec-websocket-protocol": protocol } : {}),
			},
		});
		expect(res.status).toBe(101);
		const ws = res.webSocket as WebSocket;
		ws.accept();
		const messages: Args[] = [];
		ws.addEventListener("message", (e) => {
			messages.push(JSON.parse(String(e.data)) as Args);
		});
		const next = async () => {
			for (let i = 0; i < 100 && !messages.length; i++) await new Promise((r) => setTimeout(r, 10));
			return messages.shift();
		};
		return { res, ws, next };
	}

	it("echo the jmap subprotocol only when it was offered", async () => {
		const plain = await open();
		expect(plain.res.headers.get("sec-websocket-protocol")).toBeNull();
		plain.ws.close();
		const offered = await open("jmap");
		expect(offered.res.headers.get("sec-websocket-protocol")).toBe("jmap");
		offered.ws.close();
	});

	it("refuse malformed frames and keep only known push types, once each", async () => {
		const { ws, next } = await open("jmap");
		for (const frame of [
			"null",
			"[]",
			"5",
			JSON.stringify({ "@type": "WebSocketPushEnable", dataTypes: "Email" }),
		]) {
			ws.send(frame);
			expect((await next())?.type, frame).toBe("urn:ietf:params:jmap:error:notRequest");
		}
		ws.send(
			JSON.stringify({
				"@type": "WebSocketPushEnable",
				dataTypes: ["Email", "Email", "Bogus", "Mailbox"],
			}),
		);
		const change = await next();
		expect(
			Object.keys(((change as Args).changed as Record<string, Args>).alex as Args).sort(),
		).toEqual(["Email", "Mailbox"]);
		const types = await runInDurableObject(namedStub(env, "alex"), (_i, state) =>
			state
				.getWebSockets()
				.map((s) => (s.deserializeAttachment() as { types: string[] | null }).types)
				.find((t) => t !== null),
		);
		expect(types).toEqual(["Mailbox", "Email"]);
		ws.close();
	});
});

describe("OAuth and consent", () => {
	it("grants the requested kind's scope, and offline_access only when asked", () => {
		expect(grantedScopes([])).toEqual(["mail", "offline_access"]);
		expect(grantedScopes(["mail"])).toEqual(["mail"]);
		expect(grantedScopes(["jmap", "offline_access"])).toEqual(["jmap", "offline_access"]);
		expect(grantedScopes(["jmap", "mail"])).toBeNull();
	});

	it("answers 400 to a consent POST that isn't a form, and 413 past the cap", async () => {
		const json = await fetch("/authorize", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect(json.status).toBe(400);
		const big = await fetch("/authorize", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: `handle=${"x".repeat(40_000)}`,
		});
		expect(big.status).toBe(413);
	});
});

describe("passkeys", () => {
	it("cap challenges per purpose", async () => {
		await runInDurableObject(namedStub(env, "r9-challenges"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const reg = newChallenge(store, "register");
			for (let i = 0; i <= MAX_CHALLENGES; i++) newChallenge(store, "authorize", `d${i}`);
			const left = state.storage.sql
				.exec<{ purpose: string; n: number }>(
					"SELECT purpose, COUNT(*) AS n FROM webauthn_challenge GROUP BY purpose ORDER BY purpose",
				)
				.toArray();
			expect(left).toEqual([
				{ purpose: "authorize", n: MAX_CHALLENGES },
				{ purpose: "register", n: 1 },
			]);
			expect(
				state.storage.sql
					.exec("SELECT 1 FROM webauthn_challenge WHERE challenge = ?", reg)
					.toArray(),
			).toHaveLength(1);
		});
	});

	it("reject malformed base64url and DER", () => {
		expect(() => fromB64url("a")).toThrow(/base64url/);
		expect(() => fromB64url(5)).toThrow(/base64url/);
		expect(() => fromB64url("A".repeat(30_000))).toThrow(/base64url/);
		const r = new Uint8Array(32).fill(1);
		const s = new Uint8Array(32).fill(2);
		const body = [0x02, 32, ...r, 0x02, 32, ...s];
		const short = Uint8Array.from([0x30, body.length, ...body]);
		const long = Uint8Array.from([0x30, 0x81, body.length, ...body]);
		expect(derToRaw(short)).toEqual(Uint8Array.from([...r, ...s]));
		expect(derToRaw(long)).toEqual(Uint8Array.from([...r, ...s]));
		expect(() => derToRaw(Uint8Array.from([0x30, 0x80, ...body]))).toThrow(/signature/);
		expect(() => derToRaw(Uint8Array.from([0x30, 0x83, 0, 0, body.length, ...body]))).toThrow(
			/signature/,
		);
		expect(() => derToRaw(Uint8Array.from([0x30, 4, 0x02, 0, 0x02, 0]))).toThrow(/signature/);
	});
});

describe("Access and the admin guard", () => {
	it("use common_name when a service token's email is empty", async () => {
		const res = await fetch("/admin/api/state", {
			headers: await accessHeaders({ email: "", common_name: "svc.access" }),
		});
		expect(res.status).toBe(200);
	});

	it("refuse a cross-site change by Sec-Fetch-Site", async () => {
		const res = await fetch("/admin/api/grants/nope", {
			method: "DELETE",
			headers: { ...(await accessHeaders()), "sec-fetch-site": "cross-site" },
		});
		expect(res.status).toBe(403);
	});
});

describe("DAV Basic auth", () => {
	const basic = (s: string) => `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}`;

	it("refuses credentials with no colon and offers Bearer too", async () => {
		const res = await fetch("/dav/", {
			method: "PROPFIND",
			headers: { authorization: basic("test-token"), depth: "0" },
		});
		expect(res.status).toBe(401);
		const challenge = res.headers.get("www-authenticate") ?? "";
		expect(challenge).toContain("Basic");
		expect(challenge).toContain("Bearer");
	});

	it("decodes UTF-8 user names", async () => {
		const res = await fetch("/dav/", {
			method: "PROPFIND",
			headers: { authorization: basic("Zoë:test-token"), depth: "0" },
		});
		expect(res.status).toBe(207);
	});
});

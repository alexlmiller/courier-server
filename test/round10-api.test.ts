// Round 10 review fixes: revocation, scopes, PushDevice reconcile, queries, Core/echo, Email/get,
// downloads and admin.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import type { Actor } from "../src/jmap/audit";
import {
	emailGet,
	emailSet,
	ensureDefaultMailboxes,
	groupedAddressesOf,
	insertEmail,
	type MailContext,
	mailboxByRole,
	mailboxQuery,
} from "../src/jmap/mail";
import { noteQuery } from "../src/jmap/notes";
import { writeObject } from "../src/jmap/objects";
import type { Args, MethodError } from "../src/jmap/protocol";
import { type SubmissionContext, submissionQuery } from "../src/jmap/submission";
import { parseEmail } from "../src/mailcore";
import { b64url } from "../src/passkeys";
import { trackingEventQuery } from "../src/tracking";
import { type Authenticator, accessHeaders, addPasskey } from "./helpers";

const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const OWNER = { authorization: "Bearer test-token", "content-type": "application/json" };

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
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

async function addEmail(store: Store, bytes: Uint8Array, keywords: string[] = []): Promise<string> {
	const blobId = await writeBlob(env.BLOBS, bytes);
	const inbox = mailboxByRole(store, "inbox") as string;
	return store.tx(() =>
		insertEmail(store, {
			blobId,
			receiptId: null,
			parsed: parseEmail(bytes),
			receivedAt: Date.now(),
			mailboxIds: [inbox],
			keywords,
		}),
	);
}

function errorType(fn: () => unknown): string | null {
	try {
		fn();
		return null;
	} catch (e) {
		return (e as MethodError).type;
	}
}

// ---------------------------------------------------------------------------------------------
// OAuth helpers (as round8-auth.test.ts)

function cookies(res: Response): string {
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

async function register(): Promise<string> {
	const res = await fetch("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Round10 Client",
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { client_id: string }).client_id;
}

async function authorizeUrl(clientId: string, scope: string) {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const codeChallenge = b64url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
	);
	const q = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "s1",
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	return { q, verifier };
}

async function connect(
	scope: string,
): Promise<{ access: string; refresh?: string; grantId: string }> {
	const clientId = await register();
	const { q, verifier } = await authorizeUrl(clientId, scope);
	const page = await fetch(`/authorize?${q}`);
	expect(page.status).toBe(200);
	const text = await page.text();
	const handle = /name="handle" value="([^"]+)"/.exec(text)?.[1] as string;
	const challenge = /data-challenge="([^"]+)"/.exec(text)?.[1] as string;
	const res = await fetch(`/authorize?${q}`, {
		method: "POST",
		headers: { cookie: cookies(page), "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			handle,
			assertion: JSON.stringify(await owner.assert(challenge)),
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
	expect(tok.status).toBe(200);
	const body = (await tok.json()) as { access_token: string; refresh_token?: string };
	return {
		access: body.access_token,
		...(body.refresh_token ? { refresh: body.refresh_token } : {}),
		grantId: body.access_token.split(":")[1] as string,
	};
}

// ---------------------------------------------------------------------------------------------

describe("grant revocation on every route", () => {
	it("refuses a locally revoked device on upload, download, session, grants, feedback and DAV", async () => {
		const device = await connect("jmap");
		const auth = { authorization: `Bearer ${device.access}` };
		expect((await fetch("/jmap/session", { headers: auth })).status).toBe(200);
		const up = await fetch("/jmap/upload/alex/", { method: "POST", headers: auth, body: "x" });
		expect(up.status).toBe(201);
		const { blobId } = (await up.json()) as { blobId: string };
		// Recorded by the account only: the provider still holds the token (KV lag).
		await namedStub(env, "alex").revokeGrant(device.grantId);
		expect((await fetch("/jmap/session", { headers: auth })).status).toBe(401);
		expect(
			(await fetch("/jmap/upload/alex/", { method: "POST", headers: auth, body: "x" })).status,
		).toBe(401);
		expect((await fetch(`/jmap/download/alex/${blobId}/x.txt`, { headers: auth })).status).toBe(
			401,
		);
		expect((await fetch("/grants/", { headers: auth })).status).toBe(401);
		const feedback = await fetch("/feedback", {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ title: "t", body: "b" }),
		});
		expect(feedback.status).toBe(401);
		const dav = await fetch("/dav/", { method: "PROPFIND", headers: { ...auth, depth: "0" } });
		expect(dav.status).toBe(401);
		expect(dav.headers.get("www-authenticate")).toContain("Bearer");
	});

	it("refuses a locally revoked agent on /mcp and in the account object", async () => {
		const agent = await connect("mail offline_access");
		const init = () =>
			fetch("/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${agent.access}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "t", version: "1" },
					},
				}),
			});
		expect((await init()).status).toBe(200);
		await namedStub(env, "alex").revokeGrant(agent.grantId);
		expect((await init()).status).toBe(401);

		const stub = namedStub(env, "r10-agent");
		const body = {
			using: [CORE, MAIL],
			methodCalls: [["Mailbox/get", { accountId: "alex" }, "m"]],
		};
		const actor = (grantId?: string): Actor => ({
			kind: "agent",
			clientId: "a",
			clientName: "A",
			tool: "jmap",
			...(grantId ? { grantId } : {}),
		});
		expect((await stub.jmap(body, actor("g-live"))).status).toBe(200);
		await stub.revokeGrant("g-dead");
		expect((await stub.jmap(body, actor("g-dead"))).status).toBe(401);
		expect((await stub.jmap(body, actor())).status).toBe(401);
		expect(await stub.grantActive("g-dead")).toBe(false);
		expect(await stub.grantActive("g-live")).toBe(true);
	});
});

describe("WebSocket sessions", () => {
	const open = (actor: Args, session: Args) =>
		namedStub(env, "r10-ws").fetch(
			new Request("https://x/jmap/ws", {
				headers: {
					upgrade: "websocket",
					"x-actor": JSON.stringify(actor),
					"x-session": JSON.stringify(session),
				},
			}),
		);
	const device = { kind: "device", clientId: "c", clientName: "Phone", grantId: "g1" };

	it("fail closed without a grant or a real expiry", async () => {
		expect((await open(device, { grantId: "g1", expiresAt: null })).status).toBe(401);
		expect((await open(device, { grantId: null, expiresAt: Date.now() + 60_000 })).status).toBe(
			401,
		);
		expect((await open(device, { grantId: "g2", expiresAt: Date.now() + 60_000 })).status).toBe(
			401,
		);
		const ok = await open(device, { grantId: "g1", expiresAt: Date.now() + 60_000 });
		expect(ok.status).toBe(101);
		ok.webSocket?.accept();
		ok.webSocket?.close();
	});
});

describe("scopes", () => {
	it("refuses scope sets other than mail or jmap, with optional offline_access", async () => {
		const clientId = await register();
		for (const scope of ["offline_access", "jmap mail", "mail bogus"]) {
			const { q } = await authorizeUrl(clientId, scope);
			const res = await fetch(`/authorize?${q}`);
			expect(res.status, scope).toBe(302);
			expect(new URL(res.headers.get("location") as string).searchParams.get("error")).toBe(
				"invalid_scope",
			);
		}
		for (const scope of ["", "mail", "jmap offline_access"]) {
			const { q } = await authorizeUrl(clientId, scope);
			expect((await fetch(`/authorize?${q}`)).status, scope).toBe(200);
		}
	});

	it("issues a refresh token only with offline_access", async () => {
		expect((await connect("jmap")).refresh).toBeUndefined();
		expect((await connect("mail")).refresh).toBeUndefined();
		expect((await connect("jmap offline_access")).refresh).toBeTypeOf("string");
	});

	it("accepts only an exact form content type on the consent POST", async () => {
		const res = await fetch("/authorize", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded-foo" },
			body: "handle=x",
		});
		expect(res.status).toBe(400);
	});
});

describe("PushDevice reconcile", () => {
	it("marks owner devices, keeps them, and destroys legacy and dead-grant devices", async () => {
		const res = await fetch("/jmap/api", {
			method: "POST",
			headers: OWNER,
			body: JSON.stringify({
				using: [CORE, "https://alexmiller.net/jmap/apns"],
				methodCalls: [
					[
						"PushDevice/set",
						{
							accountId: "alex",
							create: {
								d: { deviceToken: "a1".repeat(32), bundleId: "net.alexmiller.courier" },
							},
						},
						"s",
					],
				],
			}),
		});
		const created = ((await res.json()) as { methodResponses: [string, Args, string][] })
			.methodResponses[0]?.[1].created as Record<string, Args>;
		expect(created.d?.grantId).toBe("owner");

		const stub = namedStub(env, "r10-devices");
		await runInDurableObject(stub, (_i, state) => {
			const store = new Store(state.storage, "alex");
			const make = (id: string, grant: Args) =>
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
							...grant,
						},
						"c",
					),
				);
			make("aa", { grantId: "owner" });
			make("bb", { grantId: null });
			make("cc", {});
			make("dd", { grantId: "g-live" });
			make("ee", { grantId: "g-dead" });
		});
		// Zero grace, as activation of a restore runs it: even a new device of a dead grant goes.
		expect(await stub.reconcileGrants(["g-live"], 0)).toEqual({ sockets: 0, devices: 2 });
		const left = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec<{ id: string }>("SELECT id FROM x_object WHERE type = 'PushDevice' ORDER BY id")
				.toArray()
				.map((r) => r.id),
		);
		expect(left).toEqual(["aa", "bb", "dd"]);
	});
});

describe("queries", () => {
	it("EmailSubmission/query filters and sorts", async () => {
		await inAccount("r10-subq", (store) => {
			const add = (
				id: string,
				identity: string,
				email: string,
				thread: string,
				at: number,
				state: string,
				hidden = 0,
			) =>
				store.run(
					`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state,
						created_at, hidden) VALUES (?, ?, ?, 'b', '{}', ?, ?, ?, 0, ?)`,
					id,
					email,
					identity,
					thread,
					at,
					state,
					hidden,
				);
			add("s1", "i1", "e1", "t1", 1000, "queued");
			add("s2", "i2", "e2", "t2", 2000, "accepted");
			add("s3", "i1", "e3", "t1", 3000, "canceled");
			add("s4", "i1", "e4", "t1", 4000, "accepted", 1);
			const ctx = { store, bucket: env.BLOBS, domain: "x" } as unknown as SubmissionContext;
			const q = (a: Args) => submissionQuery(ctx, { accountId: "alex", ...a }).ids;
			expect(q({})).toEqual(["s3", "s2", "s1"]);
			expect(q({ filter: { identityIds: ["i1"] } })).toEqual(["s3", "s1"]);
			expect(q({ filter: { threadIds: ["t1"] }, sort: [{ property: "sentAt" }] })).toEqual([
				"s1",
				"s3",
			]);
			expect(q({ filter: { emailIds: ["e2"] } })).toEqual(["s2"]);
			expect(q({ filter: { undoStatus: "final" } })).toEqual(["s2"]);
			expect(q({ filter: { undoStatus: "pending" } })).toEqual(["s1"]);
			expect(q({ filter: { before: "1970-01-01T00:00:02Z" } })).toEqual(["s1"]);
			expect(q({ filter: { after: "1970-01-01T00:00:02Z" } })).toEqual(["s3", "s2"]);
			expect(q({ sort: [{ property: "emailId", isAscending: false }] })).toEqual([
				"s3",
				"s2",
				"s1",
			]);
			expect(
				q({ sort: [{ property: "threadId" }, { property: "sentAt", isAscending: false }] }),
			).toEqual(["s3", "s1", "s2"]);
			expect(q({ sort: [{ property: "sentAt" }], anchor: "s2", anchorOffset: 0 })).toEqual([
				"s2",
				"s3",
			]);
			expect(errorType(() => q({ filter: { operator: "AND" } }))).toBe("unsupportedFilter");
			expect(errorType(() => q({ filter: { sendAt: "x" } }))).toBe("unsupportedFilter");
			expect(errorType(() => q({ sort: [{ property: "sendAt" }] }))).toBe("unsupportedSort");
			expect(errorType(() => q({ filter: { before: "never" } }))).toBe("invalidArguments");
			expect(errorType(() => q({ anchor: "nope" }))).toBe("anchorNotFound");
		});
	});

	it("Mailbox/query sorts, sorts and filters as a tree, and takes an anchor", async () => {
		await inAccount("r10-mbq", (store, ctx) => {
			const add = (id: string, name: string, sort: number, parent: string | null) =>
				store.run(
					"INSERT INTO mailbox (id, name, parent_id, sort_order) VALUES (?, ?, ?, ?)",
					id,
					name,
					parent,
					sort,
				);
			add("m1", "Beta", 1, null);
			add("m2", "alpha", 2, null);
			add("m3", "child", 0, "m1");
			const q = (a: Args) =>
				mailboxQuery(ctx, { accountId: "alex", ...a, filter: a.filter ?? { hasAnyRole: false } })
					.ids;
			expect(q({})).toEqual(["m3", "m1", "m2"]);
			expect(q({ sort: [{ property: "name" }] })).toEqual(["m2", "m1", "m3"]);
			expect(q({ sort: [{ property: "name", isAscending: false }] })).toEqual(["m3", "m1", "m2"]);
			expect(q({ sort: [{ property: "sortOrder" }], sortAsTree: true })).toEqual([
				"m1",
				"m3",
				"m2",
			]);
			expect(q({ filter: { name: "child" } })).toEqual(["m3"]);
			expect(q({ filter: { name: "child" }, filterAsTree: true })).toEqual([]);
			expect(q({ sort: [{ property: "name" }], anchor: "m1", anchorOffset: -1 })).toEqual([
				"m2",
				"m1",
				"m3",
			]);
			expect(errorType(() => q({ anchor: "nope" }))).toBe("anchorNotFound");
			expect(errorType(() => q({ sort: [{ property: "role" }] }))).toBe("unsupportedSort");
		});
	});

	it("ThreadNote/query honors every sort key, and TrackingEvent/query checks every comparator", async () => {
		await inAccount("r10-noteq", (store, ctx) => {
			const add = (id: string, created: number, updated: number) =>
				store.run(
					"INSERT INTO x_thread_note (id, thread_id, anchor_email_ids, body, created, updated) VALUES (?, 't', '[]', '', ?, ?)",
					id,
					created,
					updated,
				);
			add("n1", 1, 5);
			add("n2", 2, 5);
			add("n3", 3, 1);
			const q = (sort: Args[]) => noteQuery(ctx, { accountId: "alex", sort }).ids;
			expect(q([{ property: "updated", isAscending: false }, { property: "created" }])).toEqual([
				"n1",
				"n2",
				"n3",
			]);
			expect(
				q([
					{ property: "updated", isAscending: false },
					{ property: "created", isAscending: false },
				]),
			).toEqual(["n2", "n1", "n3"]);
			expect(
				errorType(() =>
					trackingEventQuery(ctx, {
						accountId: "alex",
						sort: [{ property: "at" }, { property: "bogus" }],
					}),
				),
			).toBe("unsupportedSort");
		});
	});
});

describe("Core/echo", () => {
	it("returns its arguments without an account", async () => {
		const res = await fetch("/jmap/api", {
			method: "POST",
			headers: OWNER,
			body: JSON.stringify({ using: [CORE], methodCalls: [["Core/echo", { hello: [1] }, "e"]] }),
		});
		const out = (await res.json()) as { methodResponses: unknown[] };
		expect(out.methodResponses).toEqual([["Core/echo", { hello: [1] }, "e"]]);
	});
});

describe("Email/get headers", () => {
	it("keeps address groups", () => {
		expect(groupedAddressesOf('Friends: a@x.example, "B, b" <b@y.example>;, c@z.example')).toEqual([
			{
				name: "Friends",
				addresses: [
					{ name: null, email: "a@x.example" },
					{ name: "B, b", email: "b@y.example" },
				],
			},
			{ name: null, addresses: [{ name: null, email: "c@z.example" }] },
		]);
		expect(groupedAddressesOf("Undisclosed recipients:;")).toEqual([
			{ name: "Undisclosed recipients", addresses: [] },
		]);
	});

	it("answers header: body properties per part and validates them", async () => {
		await inAccount("r10-parthdr", async (store, ctx) => {
			const id = await addEmail(
				store,
				raw([
					"From: Ann <ann@example.com>",
					"To: Team: x@example.com, y@example.com;, z@example.com",
					"Subject: parts",
					"MIME-Version: 1.0",
					'Content-Type: multipart/mixed; boundary="b"',
					"",
					"--b",
					"Content-Type: text/plain",
					"X-Part: one",
					"",
					"hello",
					"--b--",
				]),
			);
			const out = await emailGet(ctx, {
				accountId: "alex",
				ids: [id],
				properties: ["header:To:asGroupedAddresses", "header:To:asAddresses", "textBody"],
				bodyProperties: ["partId", "header:X-Part:asText"],
			});
			const email = (out.list as Args[])[0] as Args;
			expect(email["header:To:asGroupedAddresses"]).toEqual([
				{
					name: "Team",
					addresses: [
						{ name: null, email: "x@example.com" },
						{ name: null, email: "y@example.com" },
					],
				},
				{ name: null, addresses: [{ name: null, email: "z@example.com" }] },
			]);
			expect(email["header:To:asAddresses"]).toHaveLength(3);
			expect(email.textBody).toEqual([{ partId: "1", "header:X-Part:asText": "one" }]);
			const bad = await emailGet(ctx, {
				accountId: "alex",
				ids: [id],
				properties: ["textBody"],
				bodyProperties: ["header:X Part"],
			}).catch((e) => (e as MethodError).type);
			expect(bad).toBe("invalidArguments");
		});
	});
});

describe("Email/set keywords", () => {
	it("refuses two patch paths for one keyword in different case", async () => {
		await inAccount("r10-kw", async (store, ctx) => {
			const id = await addEmail(store, raw(["From: a@example.com", "Subject: k", "", "x"]));
			const out = await emailSet(ctx, {
				accountId: "alex",
				update: { [id]: { "keywords/$Seen": true, "keywords/$seen": null } },
			});
			expect((out.notUpdated as Record<string, Args>)[id]?.type).toBe("invalidPatch");
		});
	});
});

describe("downloads", () => {
	it("serve only blobs the account names", async () => {
		const orphan = await writeBlob(env.BLOBS, new TextEncoder().encode("orphan"));
		const auth = { authorization: "Bearer test-token" };
		expect((await fetch(`/jmap/download/alex/${orphan}/x.txt`, { headers: auth })).status).toBe(
			404,
		);
		expect((await fetch(`/jmap/download/alex/${orphan}_1/x.txt`, { headers: auth })).status).toBe(
			404,
		);
		const visible = await inAccount("r10-blob", async (store) => {
			const id = await addEmail(store, raw(["From: a@example.com", "Subject: b", "", "x"]));
			return store.one<{ b: string }>("SELECT blob_id AS b FROM email WHERE id = ?", id)?.b;
		});
		const stub = namedStub(env, "r10-blob");
		expect(await stub.blobVisible(visible as string)).toBe(true);
		expect(await stub.blobVisible(`${visible}_1`)).toBe(true);
		expect(await stub.blobVisible(orphan)).toBe(false);
	});
});

describe("admin", () => {
	it("refuses a body that isn't JSON with 415", async () => {
		const admin = { ...(await accessHeaders()), origin: ORIGIN };
		for (const path of ["/admin/api/passkeys", "/admin/restore"]) {
			const res = await fetch(path, {
				method: "POST",
				headers: { ...admin, "content-type": "text/plain" },
				body: "{}",
			});
			expect(res.status, path).toBe(415);
		}
	});
});

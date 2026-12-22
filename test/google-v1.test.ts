// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { readBlob } from "../src/account/blobs";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { finishConnect, googleSetup, type Purpose, startConnect } from "../src/admin/google";
import type { Fetcher } from "../src/dav/feed";
import { googleAction, runGmailJob } from "../src/google/account";
import { takeout, takeoutLabels } from "../src/google/takeout";
import { upsertGoogleSync } from "../src/jmap/google-calendar";
import { ensureDefaultMailboxes, updateEmail } from "../src/jmap/mail";
import { accessHeaders, addPasskey } from "./helpers";

const cfg = {
	ACCOUNT_ID: "member-a",
	PUBLIC_ORIGIN: "https://mail.example.com",
	GOOGLE_OAUTH_CLIENT: JSON.stringify({ clientId: "cid", clientSecret: "synthetic" }),
	GOOGLE_TOKEN_KEY: "k".repeat(32),
};
function settings() {
	return { ...cfg, BLOBS: env.BLOBS };
}
function mailbox(fn: (db: Store) => Promise<void>) {
	const stub = namedStub(env, `google-${crypto.randomUUID()}`);
	return runInDurableObject(stub, async (_, state) => {
		migrate(state.storage);
		const db = new Store(state.storage, cfg.ACCOUNT_ID, "owner");
		db.tx(() => ensureDefaultMailboxes(db));
		await fn(db);
	});
}
const raw = (id: string, labels = "Inbox,Unread") =>
	[
		"From: Sender <sender@example.test>",
		"To: Reader <reader@example.test>",
		"Date: Tue, 1 Dec 2026 12:00:00 +0000",
		`Subject: Welcome ${id}`,
		`Message-ID: <${id}@example.test>`,
		`X-Gmail-Labels: ${labels}`,
		"",
		"Body",
		"",
	].join("\r\n");
const attach = (db: Store, purpose: Purpose) =>
	googleAction(db, settings(), {
		kind: "connect",
		email: "reader@example.test",
		token: "synthetic-refresh",
		grant: { subject: "opaque-subject", clientId: "cid", purpose },
	});
function src(db: Store) {
	const row = db.one<{
		id: string;
		gen: number;
		cursor: string | null;
		phase: string;
		status: string;
		pending: string | null;
		error: string | null;
	}>("SELECT id,gen,cursor,phase,status,pending,error FROM gmail_source");
	if (!row) throw Error("missing source");
	return row;
}
const encode = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
describe("Member Google connections", () => {
	it("keeps the setup guide aligned with the callback and scopes for every consent option", async () => {
		const setup = googleSetup(cfg);
		expect(setup.redirectUri).toBe("https://mail.example.com/admin/google/callback");
		for (const [purpose, feature] of [
			["gmail-once", "gmail"],
			["gmail-sync", "gmail"],
			["calendar", "calendar"],
			["calendar-write", "calendarWrite"],
		] as const) {
			const start = await startConnect(cfg, undefined, "member", purpose);
			const params = new URL(start.location).searchParams;
			expect(params.get("redirect_uri")).toBe(setup.redirectUri);
			expect(params.get("scope")?.split(" ")).toEqual(setup.scopes[feature]);
		}
	});
	it("checks identity, nonce, PKCE, mailbox, feature and member before saving a grant", async () => {
		const keys = (await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				hash: "SHA-256",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
			},
			true,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
		const start = await startConnect(cfg, undefined, "member", "gmail-sync");
		const params = new URL(start.location).searchParams;
		expect(params.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly openid email");
		const query = { code: "demo", state: params.get("state") ?? "" };
		const saved: unknown[] = [];
		const save = async (...args: unknown[]) => {
			saved.push(args);
		};
		const payload = {
			iss: "https://accounts.google.com",
			sub: "opaque-subject",
			email: "Reader@example.test",
			email_verified: true,
			aud: "cid",
			exp: Math.floor(Date.now() / 1000) + 300,
			nonce: params.get("nonce"),
		};
		let requests = 0;
		const provider: Fetcher = async (url, init) => {
			expect(new Request(url, init).redirect).toBe("manual");
			requests++;
			if (url.endsWith("/certs"))
				return Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "demo" }] });
			const verifier = new URLSearchParams(String(init.body)).get("code_verifier");
			expect(verifier).toBeTruthy();
			const challenge = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(verifier ?? ""),
			);
			expect(encode(String.fromCharCode(...new Uint8Array(challenge)))).toBe(
				params.get("code_challenge"),
			);
			const input = `${encode(JSON.stringify({ alg: "RS256", kid: "demo" }))}.${encode(JSON.stringify(payload))}`;
			const signature = await crypto.subtle.sign(
				"RSASSA-PKCS1-v1_5",
				keys.privateKey,
				new TextEncoder().encode(input),
			);
			return Response.json({
				id_token: `${input}.${encode(String.fromCharCode(...new Uint8Array(signature)))}`,
				scope: params.get("scope"),
				refresh_token: "token",
			});
		};
		const finish = (member: string, account = cfg.ACCOUNT_ID) =>
			finishConnect({ ...cfg, ACCOUNT_ID: account }, query, start.cookie, provider, save, member);
		expect((await finish("other")).location).toContain("gerror=state");
		expect((await finish("member", "other")).location).toContain("gerror=state");
		expect(requests).toBe(0);
		expect((await finish("member")).location).toBe("/admin/google/");
		expect(saved).toEqual([
			[
				"reader@example.test",
				"token",
				{ subject: "opaque-subject", purpose: "gmail-sync", clientId: "cid" },
			],
		]);
		payload.nonce = "other";
		expect((await finish("member")).location).toContain("gerror=identity");
		expect(saved).toHaveLength(1);
	});

	it("requires a separate calendar write grant and stops two-way sync on downgrade", () =>
		mailbox(async (db) => {
			await attach(db, "calendar");
			const accountId = db.one<{ id: string }>("SELECT id FROM cal_account")?.id;
			if (!accountId) throw new Error("No calendar account");
			const mirror = (mode: "import-only" | "read-only" | "two-way") =>
				upsertGoogleSync(db, ["reader@example.test"], {
					googleCalendarId: "primary",
					calendarSlug: "example",
					accountId,
					mode,
				});
			expect(mirror("import-only").mode).toBe("import-only");
			expect(mirror("read-only").mode).toBe("read-only");
			expect(() => mirror("two-way")).toThrow(/write access/);
			await attach(db, "calendar-write");
			expect(mirror("two-way").mode).toBe("two-way");
			await attach(db, "calendar");
			expect(db.one("SELECT mode FROM google_cal_sync")?.mode).toBe("read-only");
			expect(db.one("SELECT 1 FROM journal WHERE args LIKE '%synthetic-refresh%'")).toBeUndefined();
		}));

	it("backfills google_sub when reconnecting a pre-migration calendar account without one", () =>
		mailbox(async (db) => {
			db.tx(() =>
				db.run(
					"INSERT INTO cal_account (id, email, created_at, last_ok_at, google_sub, google_can_write) VALUES ('ga_legacy', 'reader@example.test', 1, 1, NULL, 0)",
				),
			);
			await attach(db, "calendar-write");
			const row = db.one<{ id: string; google_sub: string | null; google_can_write: number }>(
				"SELECT id, google_sub, google_can_write FROM cal_account WHERE email='reader@example.test'",
			);
			expect(row).toEqual({
				id: "ga_legacy",
				google_sub: "opaque-subject",
				google_can_write: 1,
			});
			// Once pinned to opaque-subject, a different Google subject with the same email is still refused.
			await expect(
				googleAction(db, settings(), {
					kind: "connect",
					email: "reader@example.test",
					token: "other-token",
					grant: { subject: "sub-2", purpose: "calendar-write", clientId: "cid" },
				}),
			).rejects.toThrow("unmatched-calendar-account");
		}));

	it("imports Takeout labels, skips exact repeats and keeps same-ID ambiguities for review", () =>
		mailbox(async (db) => {
			expect(takeoutLabels('Inbox,"Family, friends","a ""quote"""')).toEqual([
				"Inbox",
				"Family, friends",
				'a "quote"',
			]);
			const message = new TextEncoder().encode(raw("same", 'Draft,Starred,"Family, friends"'));
			expect((await takeout(db, env.BLOBS, message)).status).toBe("imported");
			expect((await takeout(db, env.BLOBS, message)).duplicate).toBe(true);
			expect((await takeout(db, env.BLOBS, new TextEncoder().encode(raw("same")))).status).toBe(
				"review",
			);
			expect(db.one("SELECT 1 FROM mailbox WHERE name='Family, friends'")).toBeTruthy();
			expect(db.one("SELECT 1 FROM email_keyword WHERE keyword='$draft'")).toBeTruthy();
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(2);
			expect(db.one("SELECT 1 FROM outbox")).toBeUndefined();
		}));

	it("unescapes only mboxrd body lines and resumes by the original archive digest", () =>
		mailbox(async (db) => {
			const encoder = new TextEncoder();
			const bytes = (body: string) =>
				new Uint8Array([
					...encoder.encode(raw("archive").replace("Body\r\n", "") + body),
					0xff,
					0x00,
					0x80,
					0x0a,
				]);
			const archived = bytes(">From Pal\r\n>>From Alice\n>Fromage\n >From Bob\n");
			const expected = bytes("From Pal\r\n>From Alice\n>Fromage\n >From Bob\n");
			const result = await takeout(db, env.BLOBS, archived);
			expect(result.status).toBe("imported");
			const blob = db.one<{ blob_id: string }>("SELECT blob_id FROM email");
			expect(await readBlob(env.BLOBS, blob?.blob_id ?? "")).toEqual(expected);
			const resumed = await takeout(db, env.BLOBS, archived);
			expect(resumed).toMatchObject({ remoteId: result.remoteId, duplicate: true });
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(1);
		}));

	it("resumes pages, retains local edits and removals, recovers expired history, and fences old jobs", () =>
		mailbox(async (db) => {
			await attach(db, "gmail-sync");
			let stage = "list",
				requests = 0;
			const api: Fetcher = async (url, init) => {
				expect(new Request(url, init).redirect).toBe("manual");
				if (url.endsWith("/token"))
					return Response.json({ access_token: "access", expires_in: 600 });
				requests++;
				expect(init.method).toBe("GET");
				const u = new URL(url),
					p = u.pathname.split("/").at(-1) ?? "";
				if (p === "labels")
					return Response.json({ labels: [{ type: "user", id: "Label_1", name: "Family" }] });
				if (p === "profile") return Response.json({ historyId: "100" });
				if (p === "messages")
					return Response.json({
						messages: Array.from({ length: 6 }, (_, i) => ({ id: String(i) })),
					});
				if (p === "history") {
					if (stage === "expired") return new Response(null, { status: 404 });
					return Response.json({
						historyId: "102",
						history: [
							{
								messages: [{ id: "1" }],
								labelsAdded: [{ message: { id: "1" } }],
								messagesDeleted: [{ message: { id: "2" } }],
							},
						],
					});
				}
				if (p === "2" && stage === "history") return new Response(null, { status: 404 });
				return Response.json({
					id: p,
					internalDate: "1796126400000",
					raw: encode(raw(p)),
					labelIds: stage === "list" ? ["INBOX", "UNREAD", "Label_1"] : ["STARRED"],
				});
			};
			const tick = () => runGmailJob(db, settings(), src(db), api);
			await tick();
			expect(src(db)).toMatchObject({ phase: "list", cursor: "100", error: null });
			const old = src(db);
			await tick();
			expect(src(db).pending).toContain('"5"');
			const before = requests;
			await runGmailJob(db, settings(), old, api);
			expect(requests).toBe(before);
			await tick();
			await tick();
			expect(src(db).phase).toBe("history");
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(6);
			expect(db.one("SELECT 1 FROM mailbox WHERE name='Family'")).toBeTruthy();
			const item = db.one<{ email_id: string }>(
				"SELECT email_id FROM gmail_item WHERE remote_id='1'",
			);
			if (!item) throw new Error("missing local item");
			db.tx(() => updateEmail(db, item.email_id, { keywords: { $answered: true } }));
			stage = "history";
			await tick();
			expect(src(db)).toMatchObject({ cursor: "102", error: null });
			expect(
				db.one(
					"SELECT 1 FROM email_keyword WHERE email_id=? AND keyword='$answered'",
					item.email_id,
				),
			).toBeTruthy();
			expect(
				db.one(
					"SELECT 1 FROM email_keyword WHERE email_id=? AND keyword='$flagged'",
					item.email_id,
				),
			).toBeTruthy();
			expect(db.one("SELECT status FROM gmail_item WHERE remote_id='2'")?.status).toBe("removed");
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(6);
			stage = "expired";
			await tick();
			expect(src(db)).toMatchObject({ phase: "start", cursor: null });
			const { id } = src(db);
			await googleAction(db, settings(), { kind: "pause", id });
			const calls = requests;
			await tick();
			expect(requests).toBe(calls);
			await googleAction(db, settings(), { kind: "resume", id });
			await tick();
			expect(src(db).phase).toBe("list");
			await tick();
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(6);
			expect(db.one("SELECT 1 FROM journal WHERE args LIKE '%synthetic-refresh%'")).toBeUndefined();
			await googleAction(db, settings(), { kind: "unlink", id });
			expect(db.one("SELECT 1 FROM gmail_secret")).toBeUndefined();
			expect(src(db).status).toBe("unlinked");
		}));

	it("drops a one-time token after catch-up and never inserts an exact Takeout match again", () =>
		mailbox(async (db) => {
			await attach(db, "gmail-once");
			await takeout(db, env.BLOBS, new TextEncoder().encode(raw("single")));
			const api: Fetcher = async (url) => {
				if (url.endsWith("/token")) return Response.json({ access_token: "access" });
				if (url.endsWith("/labels")) return Response.json({ labels: [] });
				if (url.endsWith("/profile") || url.includes("/history?"))
					return Response.json({ historyId: "12" });
				if (url.includes("/messages?")) return Response.json({ messages: [{ id: "single" }] });
				return Response.json({ id: "single", internalDate: "10000", raw: encode(raw("single")) });
			};
			for (let i = 0; i < 4; i++) await runGmailJob(db, settings(), src(db), api);
			expect(src(db).status).toBe("complete");
			expect(db.one("SELECT 1 FROM gmail_secret")).toBeUndefined();
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(1);
			expect(db.one("SELECT status FROM gmail_item WHERE remote_id='single'")?.status).toBe(
				"linked",
			);
		}));
	it("requires explicit local purge and preserves linked or edited messages", () =>
		mailbox(async (db) => {
			await attach(db, "gmail-sync");
			const { id } = src(db);
			const confirm = {
				kind: "purge" as const,
				id,
				generation: src(db).gen,
				confirmation: "reader@example.test",
			};
			await expect(googleAction(db, settings(), confirm)).rejects.toThrow("unlink-and-confirm");
			await takeout(db, env.BLOBS, new TextEncoder().encode(raw("a")));
			const api: Fetcher = async (url) => {
				const path = new URL(url).pathname.split("/").at(-1) ?? "";
				if (path === "token") return Response.json({ access_token: "access" });
				if (path === "labels") return Response.json({ labels: [] });
				if (path === "profile") return Response.json({ historyId: "12" });
				if (path === "messages")
					return Response.json({ messages: [{ id: "a" }, { id: "b" }, { id: "c" }] });
				return Response.json({ id: path, internalDate: "10000", raw: encode(raw(path)) });
			};
			await runGmailJob(db, settings(), src(db), api);
			await runGmailJob(db, settings(), src(db), api);
			const edited = db.one<{ email_id: string }>(
				"SELECT email_id FROM gmail_item WHERE remote_id='b'",
			)?.email_id;
			if (!edited) throw new Error("missing copied message");
			db.tx(() => updateEmail(db, edited, { keywords: { $flagged: true } }));
			await googleAction(db, settings(), { kind: "unlink", id });
			await expect(googleAction(db, settings(), confirm)).rejects.toThrow("source-changed");
			confirm.generation = src(db).gen;

			await expect(
				googleAction(db, settings(), { ...confirm, confirmation: "wrong" }),
			).rejects.toThrow("unlink-and-confirm");
			expect(await googleAction(db, settings(), confirm)).toEqual({
				deleted: 1,
				kept: 2,
				more: false,
			});
			expect(db.one("SELECT count(*) AS n FROM email")?.n).toBe(2);
			expect(db.one("SELECT 1 FROM gmail_source")).toBeUndefined();
			expect(db.one("SELECT 1 FROM gmail_item WHERE source='takeout'")).toBeTruthy();
		}));
	it("serves member-only controls and imports a bounded Takeout message", async () => {
		const path = "https://mail.test/admin/google/";
		const headers = {
			...(await accessHeaders()),
			origin: "https://mail.test",
			"content-type": "application/json",
		};
		const get = (suffix: string) => exports.default.fetch(new Request(path + suffix, { headers }));
		const post = (suffix: string, body: unknown) =>
			exports.default.fetch(
				new Request(path + suffix, { method: "POST", headers, body: JSON.stringify(body) }),
			);
		expect((await exports.default.fetch(new Request(`${path}status`))).status).toBe(403);
		const page = await get("");
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
		expect((await get("app.js")).headers.get("content-type")).toContain("text/javascript");
		expect((await post("command", { kind: "connect", id: "source" })).status).toBe(400);
		const auth = await addPasskey(env.ACCOUNT_ID);
		const purge = { id: "fake-source", generation: 1, confirmation: "demo@example.test" };
		expect((await post("purge/confirm", purge)).status).toBe(403);
		const options = await (await post("purge/options", purge)).json<{ challenge: string }>();
		const assertion = await auth.assert(options.challenge);
		expect((await post("purge/confirm", { ...purge, generation: 2, assertion })).status).toBe(403);
		const target = namedStub(env, env.ACCOUNT_ID);
		await runInDurableObject(target, async (_, state) => {
			const db = new Store(state.storage, env.ACCOUNT_ID);
			db.tx(() => {
				db.run(
					"INSERT INTO gmail_source(id,subject,email,mode,status,gen) VALUES(?,?,?,'once','complete',1)",
					purge.id,
					"fixture",
					purge.confirmation,
				);
				for (let i = 0; i < 51; i++)
					db.run(
						"INSERT INTO gmail_item(source,remote_id,labels,status,inventory,size) VALUES(?,?,'[]','oversize',1,0)",
						purge.id,
						String(i),
					);
			});
		});
		const retry = await (await post("purge/options", purge)).json<{ challenge: string }>();
		const accepted = await post("purge/confirm", {
			...purge,
			assertion: await auth.assert(retry.challenge),
		});
		expect(await accepted.json()).toMatchObject({ more: true });
		await runInDurableObject(target, async (_, state) => {
			const db = new Store(state.storage, env.ACCOUNT_ID);
			if (db.one("SELECT 1 FROM gmail_source WHERE id=?", purge.id)) {
				expect(src(db).status).toBe("purging");
				await runGmailJob(db, settings(), src(db), async () => {
					throw Error("No Google requests during purge");
				});
			}
			expect(db.one("SELECT 1 FROM gmail_source WHERE id=?", purge.id)).toBeUndefined();
		});
		expect((await post("takeout", { message: btoa(raw("route")) })).status).toBe(200);
		for (const duplicate of [false, true]) {
			const bad = await post("takeout", { message: btoa("headerless") });
			expect(bad.status).toBe(422);
			expect(await bad.json()).toMatchObject({ status: "unreadable", duplicate });
		}
		expect((await post("takeout", { message: btoa(raw("next")) })).status).toBe(200);
		const status = await get("status");
		expect(status.headers.get("cache-control")).toBe("no-store");
		expect(await status.json()).toMatchObject({
			redirectUri: `${path}callback`,
			counts: expect.arrayContaining([
				expect.objectContaining({ source: "takeout", status: "imported", count: 2 }),
				expect.objectContaining({ source: "takeout", status: "unreadable", count: 1 }),
			]),
			exceptions: [{ source: "takeout", status: "unreadable", emailId: null }],
		});
	});
	it("keeps the cursor on quota errors and requests reconnection after restore", () =>
		mailbox(async (db) => {
			await attach(db, "gmail-sync");
			const { id } = src(db);
			const unavailable: Fetcher = async (url) =>
				url.endsWith("/token")
					? Response.json({ access_token: "access" })
					: new Response(null, { status: 429 });
			await runGmailJob(db, settings(), src(db), unavailable);
			expect(src(db)).toMatchObject({
				phase: "start",
				cursor: null,
				status: "active",
				error: "gmail-429",
			});
			db.run("DELETE FROM gmail_secret");
			await runGmailJob(db, settings(), src(db), unavailable);
			expect(src(db).status).toBe("reconnect");
			await attach(db, "gmail-sync");
			expect(src(db)).toMatchObject({ id, status: "active", error: null });
			expect(db.one("SELECT count(*) AS n FROM gmail_source")?.n).toBe(1);
		}));
});

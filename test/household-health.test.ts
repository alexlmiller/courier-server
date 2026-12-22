// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { accountStub } from "../src/account/stub";
import { healthReport, healthRoutes } from "../src/household/health";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";
import { PIXEL, pixelUrl, trackingHost, trackingKey } from "../src/tracking";
import { accessHeaders } from "./helpers";

async function fixture() {
	await reset();
	const dir = directory(env);
	const operator = async () => {
		const session = await dir.human("sam@example.org", "subject-sam");
		if (!session) throw new Error("Missing operator");
		return session;
	};
	const change = async (action: Action) => {
		const user = await operator();
		const plan = await dir.plan(user, action, user.version);
		await dir.apply("sam", plan.id);
	};
	await change({
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	const session = await operator();
	const scoped = await mailbox(env, "sam", session);
	scoped.BASE_ENV = env;
	return { change, session, scoped };
}

function retry(scoped: Env, target: string, page: string, headers: Record<string, string> = {}) {
	const match = page.match(/data-repair="[^"]+" data-token="([^"]+)" data-expires="(\d+)"/);
	if (!match) throw new Error("Missing repair preview");
	return healthRoutes.request(
		`/admin/health/${target}/retry`,
		{
			method: "POST",
			headers: { origin: "https://mail.test", "content-type": "application/json", ...headers },
			body: JSON.stringify({ token: match[1], expires: Number(match[2]) }),
		},
		scoped,
	);
}

describe("operator health", () => {
	it("counts active mailbox failures without revealing receipt data, private errors or identifiers", async () => {
		const { scoped, change, session } = await fixture();
		const stub = accountStub(await mailbox(env, "lee"));
		for (const id of ["private-queued", "private-failed"]) {
			await stub.recordReceipt({
				accountId: "lee",
				receiptId: id,
				receivedAt: Date.now() - 1200000,
				mailFrom: "sender@example.net",
				rcptTo: "lee@household.test",
				source: "fixture",
				rawKey: "private-key",
				size: 25,
				sha256: "private-digest",
				authResults: null,
				forwardTo: null,
			});
		}
		await stub.failReceipt("private-failed", "private diagnostic sender@example.net");
		const page = await healthRoutes.request("/admin/health/", {}, scoped);
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain("Needs review");
		expect(html).toContain("Download support report");
		const response = await healthRoutes.request("/admin/health/support.json", {}, scoped);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-disposition")).toContain("attachment");
		expect(response.headers.get("cache-control")).toBe("no-store");
		const payload = await response.text();
		expect(JSON.parse(payload)).toMatchObject({
			active: 2,
			unavailable: 0,
			suspended: 0,
			totals: { waitingReceipts: 1, delayedReceipts: 1, failedReceipts: 1, unknownSends: 0 },
		});
		for (const text of [payload, html]) {
			for (const secret of [
				"@",
				"subject-sam",
				"private",
				"sender",
				"household.test",
				String(env.INSTALL_KEY),
				String(env.BACKUP_HMAC_KEY),
			])
				expect(text).not.toContain(secret);
		}
		expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
		expect(html).toContain("lee · Retry 1 failed receipt");
		expect(payload).not.toContain("lee");
		expect(payload).not.toContain("token");
		const member = await directory(env).human("lee@example.org", "subject-lee");
		if (!member) throw new Error("Missing member");
		for (const actor of [
			member,
			{ ...member, operator: true },
			{ ...session, device: true as const },
			{ ...session, agent: "key:test" },
			{ ...session, app: { id: "test", protocols: [] } },
		]) {
			expect((await retry({ ...scoped, HOUSEHOLD: actor }, "lee/receipts", html)).status).toBe(404);
		}
		for (const headers of [
			{ origin: "https://other.test" },
			{ "sec-fetch-site": "cross-site" },
			{ "content-type": "text/plain" },
		]) {
			expect((await retry(scoped, "lee/receipts", html, headers)).status).toBe(404);
		}
		for (const target of ["sam/receipts", "lee/copies", "lee/forwards", "lee/send"]) {
			expect((await retry(scoped, target, html)).ok).toBe(false);
		}
		expect(
			(await retry(scoped, "lee/receipts", html.replace('data-token="', 'data-token="x'))).status,
		).toBe(409);
		await change({ op: "suspend", account: "lee", suspended: true });
		expect((await retry(scoped, "lee/receipts", html)).status).toBe(404);
		expect(await healthReport(scoped)).toMatchObject({
			active: 1,
			suspended: 1,
			totals: { failedReceipts: 0, delayedReceipts: 0 },
		});
	});
	it("binds operator approval to the exact failed records and leaves shadow forwarding alone", async () => {
		const { scoped } = await fixture();
		const stub = accountStub(await mailbox(env, "lee"));
		const seed = async (id: string, forwardTo: string | null = null) => {
			await stub.recordReceipt({
				accountId: "lee",
				receiptId: id,
				receivedAt: Date.now(),
				mailFrom: "synthetic@example.net",
				rcptTo: "lee@household.test",
				source: "fixture",
				rawKey: "fixture",
				size: 25,
				sha256: "fixture",
				authResults: null,
				forwardTo,
			});
			await stub.failReceipt(id, "private diagnostic");
		};
		await seed("first");
		await seed("forward", "example@example.net");
		const page = async () => (await healthRoutes.request("/admin/health/", {}, scoped)).text();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await worker.scheduled({} as ScheduledController, { ...env, ALERT_WEBHOOK_URL: "" });
			const alerts = log.mock.calls
				.filter(([label]) => label === "ALERT")
				.map(([, text]) => text)
				.join(" ");
			expect(alerts).toContain("Mailbox lee: failed receipts");
			expect(alerts).not.toMatch(/private|first|example.net/);
		} finally {
			log.mockRestore();
		}
		const before = await page();
		expect(before).toContain("Retry 1 failed receipt");
		await seed("second");
		expect((await retry(scoped, "lee/receipts", before)).status).toBe(409);
		const after = await page();
		expect(after).toContain("Retry 2 failed receipts");
		expect(await (await retry(scoped, "lee/receipts", after)).json()).toEqual({ queued: 2 });
		expect((await retry(scoped, "lee/receipts", after)).status).toBe(409);
		expect(await stub.mailboxHealth()).toMatchObject({ failedReceipts: 1 });
	});
	it("rebuilds only the local copy of an accepted send", async () => {
		const { scoped } = await fixture();
		const stub = accountStub(await mailbox(env, "lee"));
		await stub.mailboxHealth();
		const raw = env.ACCOUNT.get(stub.id);
		await runInDurableObject(raw, async (_, state) => {
			for (const status of ["unknown", "accepted"]) {
				const id = `sensitive-${status}`;
				state.storage.sql.exec(
					"INSERT INTO outbox(id,email_id,identity_id,blob_id,envelope,thread_id,send_at,state,created_at) VALUES (?, 'e', 'i', 'b', '{}', 't', 0, ?, 0)",
					id,
					status,
				);
				state.storage.sql.exec(
					"INSERT INTO job(kind,due_at,payload,state,last_error) VALUES('sentcopy',0,?,'dead','sensitive trace')",
					JSON.stringify({ submissionId: id }),
				);
			}
		});
		const page = await (await healthRoutes.request("/admin/health/", {}, scoped)).text();
		expect(page).toContain("lee · Rebuild 1 Sent copy");
		expect(page).not.toContain("sensitive");
		expect(await (await retry(scoped, "lee/copies", page)).json()).toEqual({ queued: 1 });
		expect((await retry(scoped, "lee/copies", page)).status).toBe(409);
		await runInDurableObject(raw, async (_, state) => {
			expect(
				state.storage.sql
					.exec(
						"SELECT kind, json_extract(payload, '$.submissionId') AS id FROM job WHERE state = 'pending' AND kind IN ('sentcopy','send')",
					)
					.toArray(),
			).toEqual([{ kind: "sentcopy", id: "sensitive-accepted" }]);
			expect(state.storage.sql.exec("SELECT id FROM send_attempt").toArray()).toEqual([]);
		});
	});
	it("refuses unauthenticated, member, app and agent sessions including a stale role", async () => {
		const { scoped, session } = await fixture();
		const member = await directory(env).human("lee@example.org", "subject-lee");
		if (!member) throw new Error("Missing member");
		for (const actor of [
			undefined,
			member,
			{ ...member, operator: true },
			{ ...session, app: { id: "device", protocols: [] } },
			{ ...session, agent: "key:fixture", management: "operator" as const },
		]) {
			const untrusted = { ...scoped, ...(actor ? { HOUSEHOLD: actor } : {}) };
			if (!actor) delete untrusted.HOUSEHOLD;
			for (const path of ["/admin/health/", "/admin/health/support.json"]) {
				const response = await healthRoutes.request(path, {}, untrusted);
				expect(response.status).toBe(404);
			}
		}
		expect((await healthRoutes.request("/admin/health/", { method: "POST" }, scoped)).status).toBe(
			404,
		);
	});
	it("marks incomplete reports and discards failures containing private data", async () => {
		const { scoped } = await fixture();
		scoped.BASE_ENV = {
			...env,
			DIRECTORY: {
				getByName() {
					throw new Error("private@example.net");
				},
			},
		} as unknown as Env;
		const report = await healthReport(scoped);
		expect(report).toMatchObject({ active: 2, unavailable: 2 });
		expect(report?.actions[0]).toMatch(/could not be checked/);
		expect(JSON.stringify(report)).not.toContain("@");
	});
});

describe("monitoring endpoint", () => {
	it("returns 404 when unconfigured, rejects bad auth/methods, and serves numeric multi-mailbox metrics", async () => {
		await fixture();
		const ctx = {
			waitUntil() {},
			passThroughOnException() {},
		} as unknown as ExecutionContext;
		const req = (method = "GET", headers: Record<string, string> = {}) =>
			new Request("https://mail.test/monitoring/health", {
				method,
				headers,
			}) as unknown as Request<unknown, IncomingRequestCfProperties>;

		// Disabled by default (ACCESS_MONITOR_AUD unset)
		expect((await worker.fetch(req(), env, ctx)).status).toBe(404);

		const monEnv = { ...env, ACCESS_MONITOR_AUD: "monitor-aud" };
		expect((await worker.fetch(req("POST"), monEnv, ctx)).status).toBe(405);
		expect((await worker.fetch(req("GET"), monEnv, ctx)).status).toBe(403);

		// Wrong Access audience is rejected
		const wrongAud = await accessHeaders({ aud: ["test-aud"], email: "", common_name: "probe-id" });
		expect((await worker.fetch(req("GET", wrongAud), monEnv, ctx)).status).toBe(403);

		// Valid monitoring Access service token succeeds
		const good = await accessHeaders({
			aud: ["monitor-aud"],
			email: "",
			common_name: "probe-id",
		});
		const res = await worker.fetch(req("GET", good), monEnv, ctx);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const text = await res.text();
		const body = JSON.parse(text) as {
			schema: number;
			active: number;
			unavailable: number;
			mailboxes: Record<
				string,
				{
					object: string;
					live: Record<string, unknown>;
					replica: Record<string, unknown>;
					health: Record<string, number>;
					forwardProblems: number;
					sentCopyProblems: number;
				}
			>;
		};
		expect(body.schema).toBe(1);
		expect(body.active).toBe(2);
		expect(body.unavailable).toBe(0);
		expect(Object.keys(body.mailboxes).sort()).toEqual(["lee", "sam"]);
		expect(body.mailboxes.sam?.object).toBe("sam");
		expect(body.mailboxes.sam?.forwardProblems).toBe(0);
		expect(body.mailboxes.sam?.sentCopyProblems).toBe(0);
		expect(body.mailboxes.sam?.health.databaseBytes).toBeGreaterThan(0);
		// No mail PII or installation secrets leak
		for (const secret of ["@", "subject-sam", String(env.INSTALL_KEY), String(env.BACKUP_HMAC_KEY)])
			expect(text).not.toContain(secret);
	});
});

describe("household open tracking", () => {
	it("routes per-mailbox tracking URLs with isolated keys and preserves legacy owner URLs", async () => {
		await fixture();
		const trackEnv = { ...env, TRACKING_HMAC_KEY: "household-track-root" };
		const samKey = await trackingKey(trackEnv, "sam");
		const leeKey = await trackingKey(trackEnv, "lee");
		expect(samKey).toBeTruthy();
		expect(leeKey).toBeTruthy();
		expect(samKey).not.toBe(leeKey);
		expect(samKey).not.toBe("household-track-root");

		const host = trackingHost(trackEnv);
		const samToken = "s".repeat(22);
		const leeToken = "l".repeat(22);
		const legacyToken = "g".repeat(22);

		// Seed tracked outbox rows in sam and lee
		const past = Date.now() - 3_600_000;
		for (const [acct, rows] of [
			[
				"sam",
				[
					["sub-sam", samToken],
					["sub-legacy", legacyToken],
				],
			],
			["lee", [["sub-lee", leeToken]]],
		] as const) {
			const scoped = await mailbox(trackEnv, acct);
			await accountStub(scoped).backupStatus(false);
			const rawStub = env.ACCOUNT.getByName(`${env.INSTANCE_ID}:${acct}:${acct}`);
			await runInDurableObject(rawStub, (_i, state) => {
				for (const [subId, tok] of rows) {
					state.storage.sql.exec(
						`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at, released_at, track, tracking_token, tracking_state)
						 VALUES (?, 'e1', 'i1', 'b1', '{"mailFrom":{"email":"a@b"},"rcptTo":[{"email":"c@d"}]}', 't1', ?, 'accepted', ?, ?, 1, ?, 'noSignal')`,
						subId,
						past,
						past,
						past,
						tok,
					);
				}
			});
		}

		const fetchPixel = async (url: string) => {
			const tasks: Promise<unknown>[] = [];
			const ctx = {
				waitUntil(p: Promise<unknown>) {
					tasks.push(p);
				},
				passThroughOnException() {},
			} as unknown as ExecutionContext;
			const res = await worker.fetch(
				new Request(url, {
					headers: { "user-agent": "Mozilla/5.0 Thunderbird" },
				}) as unknown as Request<unknown, IncomingRequestCfProperties>,
				trackEnv,
				ctx,
			);
			await Promise.all(tasks);
			return res;
		};

		// 1. Valid per-mailbox URL for lee records on lee (and not sam)
		const leeUrl = await pixelUrl(host, leeKey, leeToken, Date.now(), "lee");
		expect(leeUrl).toContain(`/o/lee/${leeToken}.`);
		const r1 = await fetchPixel(leeUrl);
		expect(r1.status).toBe(200);
		expect(new Uint8Array(await r1.arrayBuffer())).toEqual(PIXEL);

		// 2. Cross-mailbox forgery (lee's key signing a sam path) returns GIF without recording
		const forged = await pixelUrl(host, leeKey, samToken, Date.now(), "sam");
		expect((await fetchPixel(forged)).status).toBe(200);

		// 3. Valid per-mailbox URL for sam records on sam
		const samUrl = await pixelUrl(host, samKey, samToken, Date.now(), "sam");
		expect((await fetchPixel(samUrl)).status).toBe(200);

		// 4. Legacy 3-part URL signed with raw TRACKING_HMAC_KEY routes to installation owner (sam)
		const legacyUrl = await pixelUrl(host, "household-track-root", legacyToken);
		expect((await fetchPixel(legacyUrl)).status).toBe(200);

		const stateOf = async (acct: string, subId: string) =>
			runInDurableObject(
				env.ACCOUNT.getByName(`${env.INSTANCE_ID}:${acct}:${acct}`),
				(_i, state) =>
					state.storage.sql
						.exec<{ s: string }>("SELECT tracking_state AS s FROM outbox WHERE id = ?", subId)
						.one().s,
			);
		expect(await stateOf("lee", "sub-lee")).toBe("possibleOpen");
		expect(await stateOf("sam", "sub-sam")).toBe("possibleOpen");
		expect(await stateOf("sam", "sub-legacy")).toBe("possibleOpen");
	});
});

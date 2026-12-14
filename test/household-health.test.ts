// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { accountStub } from "../src/account/stub";
import { healthReport, healthRoutes } from "../src/household/health";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";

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

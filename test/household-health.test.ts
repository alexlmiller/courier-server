// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { healthReport, healthRoutes } from "../src/household/health";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";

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

describe("operator health", () => {
	it("counts active mailbox failures without revealing receipt data, private errors or identifiers", async () => {
		const { scoped, change } = await fixture();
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
		await change({ op: "suspend", account: "lee", suspended: true });
		expect(await healthReport(scoped)).toMatchObject({
			active: 1,
			suspended: 1,
			totals: { failedReceipts: 0, delayedReceipts: 0 },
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

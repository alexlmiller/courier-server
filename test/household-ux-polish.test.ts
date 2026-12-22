// SPDX-License-Identifier: AGPL-3.0-only
// Household-mode regression tests for per-mailbox health breakdown, recovery epochs,
// dead-job retry, and enriched Approved changes audit details.
import { env, reset, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { adminRoutes } from "../src/admin/routes";
import { healthRoutes } from "../src/household/health";
import { householdRoutes } from "../src/household/management";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";

async function householdFixture() {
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
	return { dir, change, session, scoped };
}

describe("household UX polish: health breakdown, recovery epochs & audit details", () => {
	it("returns per-mailbox health breakdown for operators only and retries dead jobs on a target mailbox", async () => {
		const { scoped, session } = await householdFixture();
		const leeStub = accountStub(await mailbox(env, "lee"));
		await leeStub.mailboxHealth();
		const leeRaw = env.ACCOUNT.get(leeStub.id);
		await runInDurableObject(leeRaw, async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO job(kind,due_at,payload,state,last_error) VALUES('triage-classify',0,'{}','dead','boom')",
			);
			state.storage.sql.exec(
				"INSERT INTO job(kind,due_at,payload,state,last_error) VALUES('send',0,'{}','dead','ambiguous')",
			);
		});

		const res = await healthRoutes.request("/admin/health/mailboxes.json", {}, scoped);
		expect(res.status).toBe(200);
		const data = await res.json<{
			mailboxes: {
				accountId: string;
				email: string;
				deadJobs: number;
				unknownForwards: number;
			}[];
		}>();
		const leeRow = data.mailboxes.find((m) => m.accountId === "lee");
		expect(leeRow).toMatchObject({
			accountId: "lee",
			email: "lee@household.test",
			deadJobs: 2,
			unknownForwards: 0,
		});

		// Non-operator member is refused.
		const member = await directory(env).human("lee@example.org", "subject-lee");
		if (!member) throw new Error("Missing member");
		const memberEnv = await mailbox(env, "lee", member);
		memberEnv.BASE_ENV = env;
		expect((await healthRoutes.request("/admin/health/mailboxes.json", {}, memberEnv)).status).toBe(
			404,
		);

		// Operator can retry safe dead jobs for lee via /admin/api/jobs/retry-dead.
		const retryRes = await adminRoutes.request(
			"/admin/api/jobs/retry-dead",
			{
				method: "POST",
				headers: {
					origin: "https://mail.test",
					"content-type": "application/json",
				},
				body: JSON.stringify({ accountId: "lee" }),
			},
			{ ...scoped, HOUSEHOLD: session },
		);
		expect(retryRes.status).toBe(200);
		expect(await retryRes.json()).toEqual({ requeued: 1 });
	});

	it("exposes per-mailbox backup epochs on /admin/server/epochs for operators only", async () => {
		const { scoped } = await householdFixture();
		const res = await householdRoutes.request("/admin/server/epochs", {}, scoped);
		expect(res.status).toBe(200);
		const data = await res.json<{
			mailboxes: {
				id: string;
				address: string;
				currentEpoch: string | null;
				epochs: unknown[];
			}[];
		}>();
		expect(data.mailboxes.map((m) => m.id)).toEqual(expect.arrayContaining(["sam", "lee"]));

		const member = await directory(env).human("lee@example.org", "subject-lee");
		if (!member) throw new Error("Missing member");
		const memberEnv = await mailbox(env, "lee", member);
		memberEnv.BASE_ENV = env;
		expect((await householdRoutes.request("/admin/server/epochs", {}, memberEnv)).status).toBe(403);
	});

	it("records rich target detail in Approved changes audit entries", async () => {
		const { dir, change } = await householdFixture();
		await change({
			op: "alias",
			address: "family-news@household.test",
			account: "lee",
			sendAs: true,
		});
		const session = await dir.human("sam@example.org", "subject-sam");
		if (!session) throw new Error("Missing operator");
		const overview = await dir.overview(session);
		const entries = overview.audit ?? [];
		const accountEntry = entries.find((e) => e.op === "account");
		const aliasEntry = entries.find((e) => e.op === "alias");
		expect(accountEntry?.detail).toContain("lee");
		expect(accountEntry?.detail).toContain("lee@household.test");
		expect(aliasEntry?.detail).toContain("family-news@household.test");
		expect(aliasEntry?.detail).toContain("lee");
	});
});

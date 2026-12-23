// SPDX-License-Identifier: AGPL-3.0-only
import {
	createExecutionContext,
	env,
	reset,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { accountStub, namedStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";
import { acceptMessage } from "../src/ingest/accept";
import { accessHeaders, authenticator, ORIGIN } from "./helpers";

beforeEach(async () => {
	await reset();
});

async function request(cmd: string, body?: unknown, person = "sam") {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request<unknown, IncomingRequestCfProperties<unknown>>(`${ORIGIN}/admin/server/${cmd}`, {
			headers: {
				...(await accessHeaders({ sub: `${person}-login`, email: `${person}@example.org` })),
				"Content-Type": "application/json",
				origin: ORIGIN,
			},
			...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
		}),
		env,
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return res;
}

async function prepare(secondAdmin = false) {
	const d = directory(env);
	async function apply(action: Action) {
		const owner = await d.human("sam@example.org", "sam-login");
		if (!owner) throw new Error("Missing owner");
		const plan = await d.plan(owner, action, owner.version);
		await d.apply("sam", plan.id);
		return plan.id;
	}
	await apply({
		op: "account",
		id: "lee",
		login: "lee@example.org",
		address: "lee@household.test",
	});
	if (secondAdmin) await apply({ op: "role", account: "lee", role: "admin" });
	const scope = await mailbox(env, "sam"),
		live = accountStub(scope);
	const key = await authenticator();
	const reg = await live.passkeyChallenge("register");
	await live.passkeyRegister(await key.register(reg.challenge));
	const { epoch } = await live.backup();
	const copy = namedStub(scope, "restored");
	await copy.restore({ self: "restored", epoch });
	await copy.checkActivatable();
	const planId = await apply({ op: "activate", account: "sam", target: "restored" });
	async function cancel() {
		const opts = await request("abort-options", { planId });
		expect(opts.status).toBe(200);
		const { challenge } = await opts.json<{ challenge: string }>();
		const res = await request("abort", { planId, assertion: await key.assert(challenge) });
		expect(res.status).toBe(200);
		return res.json();
	}
	return { d, scope, live, copy, planId, cancel, apply };
}

it("lets the sole admin cancel a fenced restore with their passkey and recovers in-flight deliveries", async () => {
	const { d, scope, live, copy, planId, cancel, apply } = await prepare();
	await live.fence("restored");
	const record = await acceptMessage(
		scope,
		new TextEncoder().encode("From: member@example.org\r\nSubject: receipt\r\n\r\nhello"),
		{
			mailFrom: "member@example.org",
			rcptTo: "sam@household.test",
			source: "routing",
			authResults: null,
			forwardTo: null,
		},
	);
	expect(await (await request("state")).json()).toMatchObject({
		switchId: planId,
		cancelling: false,
	});
	expect((await request("abort-options", { planId }, "lee")).status).toBe(403);
	expect((await request("resume", { planId }, "lee")).status).toBe(403);
	expect((await request("abort-options", { planId: "stale" })).status).toBe(409);
	expect((await request("abort", { planId })).status).toBe(403);
	expect(await cancel()).toMatchObject({ cancelled: true });
	expect(await d.transition()).toBeNull();
	expect((await mailbox(env, "sam")).ACCOUNT_OBJECT).toBe("sam");
	expect((await live.backupStatus()).mode).toBeFalsy();
	expect((await copy.backupStatus()).mode).toBe("fenced");
	await expect(async () => copy.activate([], planId)).rejects.toThrow();
	const row = await runInDurableObject(env.ACCOUNT.getByName("fixture:sam:sam"), (_i, s) =>
		s.storage.sql.exec("SELECT status FROM receipt WHERE id=?", record.receiptId).one(),
	);
	expect(row.status).toBe("received");
	expect((await request("resume", { planId })).status).toBe(409);
	expect(await (await request("state")).json()).toMatchObject({
		audit: expect.arrayContaining([expect.objectContaining({ cancelled: true, by: "sam" })]),
	});
	await apply({ op: "routing", plus: true, catchAll: null });
}, 30000);

it("resumes an interrupted cancellation without going live on the restore", async () => {
	const { d, live, copy, planId } = await prepare();
	await live.fence("restored");
	await d.cancelling(planId, "sam");
	await copy.fence("sam", undefined, undefined, true);
	expect(await (await request("resume", { planId })).json()).toMatchObject({ cancelled: true });
	expect(await d.transition()).toBeNull();
	expect((await live.backupStatus()).mode).toBeFalsy();
	expect((await copy.backupStatus()).mode).toBe("fenced");
}, 30000);

it("finishes an already committed activation even when the operator asks to cancel", async () => {
	const { d, live, copy, planId, cancel } = await prepare();
	await live.fence("restored");
	await copy.activate([], planId);
	expect(await cancel()).toMatchObject({ activated: true });
	expect(await d.transition()).toBeNull();
	expect((await mailbox(env, "sam")).ACCOUNT_OBJECT).toBe("restored");
	expect((await live.backupStatus()).mode).toBe("fenced");
	expect((await copy.backupStatus()).mode).toBeFalsy();
}, 30000);

it("allows another server admin to complete the approved activation", async () => {
	const { d, live, copy, planId } = await prepare(true);
	expect((await request("resume", { planId: "stale" }, "lee")).status).toBe(409);
	expect((await request("resume", { planId }, "lee")).status).toBe(200);
	expect(await d.transition()).toBeNull();
	expect((await mailbox(env, "sam")).ACCOUNT_OBJECT).toBe("restored");
	expect((await live.backupStatus()).mode).toBe("fenced");
	expect((await copy.backupStatus()).mode).toBeFalsy();
}, 30000);

it("can cancel before the source is fenced", async () => {
	const { d, live, copy, cancel } = await prepare();
	expect(await cancel()).toMatchObject({ cancelled: true });
	expect(await d.transition()).toBeNull();
	expect((await live.backupStatus()).mode).toBeFalsy();
	expect((await copy.backupStatus()).mode).toBe("quarantine");
}, 30000);

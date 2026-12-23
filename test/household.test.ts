// SPDX-License-Identifier: AGPL-3.0-only

import { createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { delivery, mailbox } from "../src/household/runtime";
import { ACTIVITY } from "../src/household/shared";
import worker from "../src/index";
import { CAP_CORE, CAP_MAIL } from "../src/jmap/protocol";
import { required } from "../src/util/required";

const base = () =>
	Object.assign({}, env, {
		OPERATING_MODE: "household",
		INSTANCE_ID: "fixture",
		ACCOUNT_ID: "sam",
		ALLOWED_SENDERS: "sam@household.test",
		INSTALL_OWNER: "sam@example.org",
		INSTALL_KEY: btoa("a".repeat(32)),
		BACKUP_HMAC_KEY: "fixture-signing-key",
		ACCESS_ROOT_AUD: "root",
		CLIENT_ORIGIN: "https://client.test",
	});
async function change(e: Env, action: Action, who = "sam") {
	const d = directory(e);
	const h = await d.human(`${who}@example.org`, `subject-${who}`);
	if (!h) throw new Error("not invited");
	const plan = await d.plan(h, action, h.version);
	return d.apply(h.principal, plan.id);
}
async function setup() {
	const e = base();
	await change(e, {
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	await change(e, { op: "account", id: "family", address: "family@household.test" });
	await change(e, { op: "share", account: "family", member: "sam", role: "send" });
	await change(e, { op: "share", account: "family", member: "lee", role: "read" });
	await change(e, { op: "clients", protocols: ["jmap", "carddav"] });
	async function issue(person: string) {
		return required(
			(await change(e, { op: "password", name: "test", protocols: ["jmap", "carddav"] }, person))
				.password,
		);
	}
	const sam = await issue("sam"),
		lee = await issue("lee");
	async function req(token: string, path: string, method = "GET", body?: unknown) {
		const ctx = createExecutionContext();
		const r = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties<unknown>>(e.CLIENT_ORIGIN + path, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body ? { body: JSON.stringify(body) } : {}),
			}),
			e,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return r;
	}
	async function api(token: string, ...calls: unknown[]) {
		const res = await req(token, "/jmap/api", "POST", {
			using: [CAP_MAIL, CAP_CORE, ACTIVITY],
			methodCalls: calls,
		});
		expect(res.status).toBe(200);
		return (await res.json<{ methodResponses: [string, Record<string, unknown>, string][] }>())
			.methodResponses;
	}
	return { e, d: directory(e), req, api, sam, lee };
}
beforeEach(async () => {
	await reset();
});
describe("household", () => {
	it("separates accounts, verifies principals and invalidates stale approvals", async () => {
		const e = base(),
			d = directory(e);
		const owner = required(await d.human(e.INSTALL_OWNER, "subject-sam"));
		expect(await d.human(e.INSTALL_OWNER, "someone-else")).toBeNull();
		expect(await d.human("uninvited@example.org", "another")).toBeNull();
		const plan = await d.plan(
			owner,
			{ op: "account", id: "lee", address: "lee@household.test", login: "lee@example.org" },
			owner.version,
		);
		await d.apply("sam", plan.id);
		await expect(async () => await d.apply("sam", plan.id)).rejects.toThrow();
		const lee = required(await d.human("lee@example.org", "subject-lee"));
		await expect(
			async () => await d.plan(lee, { op: "sending", enabled: true }, lee.version),
		).rejects.toThrow();
		await change(e, {
			op: "alias",
			account: "lee",
			address: "orders@household.test",
			sendAs: false,
		});
		await change(e, { op: "routing", catchAll: null, plus: true });
		expect((await delivery(e, "orders+books@household.test"))?.ACCOUNT_ID).toBe("lee");
		expect(await delivery(e, "unknown@household.test")).toBeNull();
		const a = await mailbox(e, "sam"),
			b = await mailbox(e, "lee");
		await a.BLOBS.put("blob/same", "first");
		await b.BLOBS.put("blob/same", "second");
		expect((await a.BLOBS.list({ prefix: "blob/" })).objects.map((o) => o.key)).toEqual([
			"blob/same",
		]);
		await a.BLOBS.delete("blob/same");
		expect(await (await b.BLOBS.get("blob/same"))?.text()).toBe("second");
		expect(a.GOOGLE_TOKEN_KEY).not.toEqual(b.GOOGLE_TOKEN_KEY);
		expect(b.ALLOWED_SENDERS).toBe("lee@household.test");
		expect(await accountStub(a).getSchemaVersion()).toBeGreaterThan(0);
	});
	it("serves a scoped protocol origin and revokes one app password", async () => {
		const { e, req, d, sam, lee } = await setup();
		const session = await req(lee, "/.well-known/jmap");
		expect(session.status).toBe(200);
		expect(
			Object.keys((await session.json<{ accounts: Record<string, unknown> }>()).accounts),
		).toEqual(["lee", "family"]);
		expect((await req(lee, "/admin/")).status).toBe(404);
		expect((await req(lee, "/.well-known/caldav")).status).toBe(401);
		expect((await req(lee, "/dav/", "PROPFIND")).status).toBe(207);
		const token = await d.authenticate(lee, true);
		await change(e, { op: "revoke", key: required(required(token).app).id }, "lee");
		expect((await req(lee, "/.well-known/jmap")).status).toBe(401);
		expect((await req(sam, "/.well-known/jmap")).status).toBe(200);
	});
	it("dispatches shared and private calls in order, returns activity and honors removal", async () => {
		const { e, sam, lee, api } = await setup();
		const create = ["Mailbox/set", { accountId: "family", create: { m: { name: "Trips" } } }, "c"];
		const get = ["Mailbox/get", { accountId: "family" }, "f"];
		const a = await api(lee, create, ["Mailbox/get", { accountId: "sam" }, "b"]);
		expect(a.map((x) => x[1].type)).toEqual(["forbidden", "accountNotFound"]);
		const b = await api(sam, create, get, ["Mailbox/get", { accountId: "sam" }, "personal"]);
		expect(b[0]?.[0]).toBe("Mailbox/set");
		expect(JSON.stringify(b[1])).toContain("Trips");
		expect(JSON.stringify(b[2])).not.toContain("Trips");
		const read = await api(lee, get, ["Activity/query", { accountId: "family" }, "a"]);
		expect(JSON.stringify(read[0])).toContain("Trips");
		expect(JSON.stringify(read[1])).toContain("member:sam");
		await change(e, { op: "share", account: "family", member: "lee", role: "remove" });
		expect((await api(lee, get))[0]?.[1].type).toBe("accountNotFound");
	});
});

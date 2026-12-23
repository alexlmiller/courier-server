// SPDX-License-Identifier: AGPL-3.0-only

import { env, reset, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { accountStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { householdSession, multiRequest } from "../src/household/shared";
import { type Args, CAP_APNS, CAP_CORE, CAP_TRACKING, CAP_TRIAGE } from "../src/jmap/protocol";
import { session } from "../src/jmap/routes";
import { officialTopic } from "../src/push/envelope";
import { notifySharedDevices } from "../src/push/shared";
import { base64 } from "../src/util/ids";
import { required } from "../src/util/required";

async function setup() {
	await reset();
	const dir = directory(env);
	const user = () => dir.human("sam@example.org", "subject-sam");
	async function apply(action: Action) {
		const current = await user();
		if (!current) throw Error("Missing fixture account");
		const plan = await dir.plan(current, action, current.version);
		await dir.apply("sam", plan.id);
	}
	const role = (role: "read" | "organize" | "remove") =>
		apply({ op: "share", account: "family", member: "sam", role });
	await apply({ op: "account", id: "family", address: "family@household.test" });
	await role("read");
	async function scoped() {
		const current = await user();
		if (!current) throw Error("Missing fixture login");
		const personal = await mailbox(env, "sam", current);
		personal.BASE_ENV = env;
		return personal;
	}
	async function call(method: string, args: Args = {}, grantId = "one", accountId = "family") {
		const result = await multiRequest(
			await scoped(),
			{ using: [CAP_CORE, CAP_APNS], methodCalls: [[method, { accountId, ...args }, "c"]] },
			{ kind: "device", clientId: "app", clientName: "Courier", grantId },
		);
		if (result.status !== 200) return { status: result.status } as Args;
		return JSON.parse(result.body).methodResponses[0][1] as Args;
	}
	const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const key = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
	const legacy = { deviceToken: "ad".repeat(32), bundleId: officialTopic };
	const secure = {
		...legacy,
		route: "relay",
		publicKey: [base64(new Uint8Array(16)), base64(key)].join("."),
	};
	async function register() {
		const result = await call("PushDevice/set", { create: { d: secure } });
		expect(result.accountId).toBe("family");
		const record = (result.created as Record<string, Args>)?.d;
		expect(record).toMatchObject({ grantId: "one", eventAlerts: false });
		expect(record).not.toHaveProperty("membership");
		if (typeof record?.id !== "string") throw Error("No shared registration");
		return record.id;
	}
	const personal = accountStub(await scoped());
	const epoch = async () => {
		const first = (await dir.sharedAlertMembers("family"))[0];
		if (!first) throw Error("Missing membership");
		return first.epoch;
	};
	async function notify(kind: "code" | "other", status = 204) {
		const membership = await epoch();
		return runInDurableObject(env.ACCOUNT.get(personal.id), async (_, state) => {
			const store = new Store(state.storage, "sam");
			const requests: string[] = [];
			const result = await notifySharedDevices(
				store,
				{
					key: "",
					keyId: "",
					teamId: "",
					relay: { url: "https://relay.example.test", token: "fixture" },
				},
				"family",
				membership,
				{
					payload: {
						accountId: "family",
						emailId: "mail",
						aps: { alert: { body: "private text" } },
					},
					kind,
					collapseId: "mail",
				},
				async (_url, init) => {
					requests.push(String(init?.body));
					return new Response(null, { status });
				},
			);
			return { requests, result };
		});
	}
	return { apply, call, dir, epoch, legacy, notify, personal, register, role, scoped, secure };
}

describe("Shared mailbox alerts", () => {
	it("rebinds an encrypted device on sign-in and retires the old grant without losing alerts", async () => {
		const { call, personal, secure } = await setup();
		for (const box of ["sam", "family"]) {
			const create = (grant: string) =>
				call("PushDevice/set", { create: { d: secure } }, grant, box);
			expect(await create("one")).toMatchObject({ created: { d: { grantId: "one" } } });
			expect((await call("PushDevice/get", {}, "two", box)).list).toEqual([]);
			expect(await create("two")).toMatchObject({ created: { d: { grantId: "two" } } });
			expect((await call("PushDevice/get", {}, "one", box)).list).toEqual([]);
			expect(await create("two")).toMatchObject({ notCreated: { d: { type: "alreadyExists" } } });
		}
		await personal.revokeGrant("one");
		for (const box of ["sam", "family"])
			expect((await call("PushDevice/get", {}, "two", box)).list).toHaveLength(1);
	});
	it("scopes registrations by mailbox, grant and member, including read-only members", async () => {
		const { call, personal, legacy, register, scoped } = await setup();
		const host = await scoped();
		const advertised = () => householdSession(session(host, "https://mail.test"), host);
		expect(advertised().accounts.family?.accountCapabilities).toHaveProperty([CAP_APNS]);
		if (!host.HOUSEHOLD) throw Error("Missing household");
		host.HOUSEHOLD.app = { id: "one", protocols: ["jmap"] };
		expect(advertised().accounts.family?.accountCapabilities).not.toHaveProperty([CAP_APNS]);
		const refused = await multiRequest(
			host,
			{
				using: [CAP_CORE, CAP_APNS],
				methodCalls: [["PushDevice/get", { accountId: "family" }, "c"]],
			},
			{ kind: "owner" },
		);
		expect(JSON.parse(refused.body).methodResponses[0][1].type).toBe("forbidden");
		expect(await call("PushDevice/set", { create: { d: legacy } })).toMatchObject({
			notCreated: { d: { type: "invalidProperties" } },
		});
		expect(await call("PushDevice/set", { create: { d: legacy } }, "one", "sam")).toMatchObject({
			notCreated: { d: { type: "invalidProperties" } },
		});
		const id = await register();
		expect((await call("PushDevice/get")).list).toMatchObject([{ id, eventAlerts: false }]);
		expect((await call("PushDevice/get", {}, "two")).list).toEqual([]);
		expect(await call("PushDevice/get", { ids: [id] }, "two")).toMatchObject({ notFound: [id] });
		expect(
			await call("PushDevice/set", { update: { [id]: { name: "x" } }, destroy: [id] }, "two"),
		).toMatchObject({
			notUpdated: { [id]: { type: "notFound" } },
			notDestroyed: { [id]: { type: "notFound" } },
		});
		expect((await call("PushDevice/get", { ids: [id] }, "one", "sam")).list).toEqual([]);
		await personal.revokeGrant("one");
		expect(await call("PushDevice/get")).toMatchObject({ status: 401 });
		expect(await personal.reconcileDevices([], 0)).toBe(0);
	});
	it("encrypts alerts, filters levels, and never revives a removed or suspended membership", async () => {
		const { apply, call, dir, epoch, notify, register, role, personal } = await setup();
		const id = await register();
		const initial = await epoch();
		expect((await notify("other")).requests).toHaveLength(0);
		const sent = await notify("code");
		expect(sent.result).toMatchObject({ sent: 1 });
		expect(sent.requests[0]).toContain("sealed");
		expect(sent.requests[0]).not.toContain("private text");
		await role("organize");
		expect(await epoch()).toBe(initial);
		await role("remove");
		expect(await dir.sharedAlertMembers("family")).toEqual([]);
		expect((await call("PushDevice/get")).type).toBe("accountNotFound");
		await role("read");
		expect(await epoch()).not.toBe(initial);
		expect((await call("PushDevice/get")).list).toEqual([]);
		expect((await notify("code")).requests).toHaveLength(0);
		expect(await register()).not.toBe(id);
		await apply({ op: "suspend", account: "family", suspended: true });
		expect(await dir.sharedAlertMembers("family")).toEqual([]);
		await apply({ op: "suspend", account: "family", suspended: false });
		expect((await notify("code")).requests).toHaveLength(0);
		await register();
		expect((await notify("code", 410)).result.removed).toBe(1);
		expect((await call("PushDevice/get")).list).toEqual([]);
		await register();
		expect(await personal.reconcileDevices([], 0)).toBe(1);
		expect((await notify("code")).requests).toHaveLength(0);
	});
});

it("derives per-mailbox tracking keys and leaves unbound contextual sorting off in a household", async () => {
	await reset();
	const off = await mailbox({ ...env, TRACKING_HMAC_KEY: "", SEMANTIC_AI_ENABLED: "true" }, "sam");
	const offAdvertised = session(off, off.PUBLIC_ORIGIN);
	expect(off.TRACKING_HMAC_KEY).toBe("");
	expect(offAdvertised.capabilities).not.toHaveProperty([CAP_TRACKING]);
	expect(offAdvertised.primaryAccounts).not.toHaveProperty([CAP_TRACKING]);
	const offCaps = required(offAdvertised.accounts.sam).accountCapabilities;
	expect(offCaps).not.toHaveProperty([CAP_TRACKING]);
	expect(offCaps[CAP_TRIAGE].contextualImport).toBe(false);

	const on = await mailbox(
		{ ...env, TRACKING_HMAC_KEY: "shared-secret", SEMANTIC_AI_ENABLED: "true" },
		"sam",
	);
	const onAdvertised = session(on, on.PUBLIC_ORIGIN);
	expect(on.TRACKING_HMAC_KEY).toBeTruthy();
	expect(on.TRACKING_HMAC_KEY).not.toBe("shared-secret");
	expect(onAdvertised.capabilities).toHaveProperty([CAP_TRACKING]);
	expect(onAdvertised.primaryAccounts).toMatchObject({ [CAP_TRACKING]: "sam" });
	expect(required(onAdvertised.accounts.sam).accountCapabilities[CAP_TRACKING]).toEqual({
		retentionDays: 180,
	});
});

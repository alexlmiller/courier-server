// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { applyOrdinary, planChange, settings } from "../src/household/management";
import { directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { pushRoutes, relayConfig } from "../src/push/envelope";

beforeEach(async () => {
	await reset();
});
it("allows a trusted key to change preferences but routes administrative changes to the passkey holder", async () => {
	const d = directory(env);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("missing owner");
	await d.associate("device.access", "sam", "key:settings");
	const agent = await d.service("device.access", true);
	if (!agent) throw new Error("missing agent");
	const target = await mailbox(env, "sam", agent);
	await expect(settings(target, agent)).rejects.toThrow();
	const grant = await d.plan(
		owner,
		{ op: "delegate", agent: "key:settings", role: "member" },
		owner.version,
	);
	await d.apply("sam", grant.id);
	const granted = await d.service("device.access", true);
	if (!granted) throw new Error("missing grant");
	const state = await settings(target, granted);
	expect(state.operator).toBe(false);
	expect(state).not.toHaveProperty("server");
	expect(state).not.toHaveProperty("secrets");
	await expect(
		planChange(target, granted, { op: "sending", enabled: true }, state.version),
	).rejects.toThrow();
	const request = await planChange(
		target,
		granted,
		{
			op: "setting",
			key: "server.calendarAlertMinutes",
			valueJSON: "15",
			state: state.mailbox.state,
		},
		state.version,
	);
	expect(request.confirmation).toBe(false);
	const result = await applyOrdinary(target, granted, request.plan.id);
	const newer = await settings(target, granted);
	expect(newer.mailbox.items).toContainEqual(
		expect.objectContaining({ key: "server.calendarAlertMinutes", valueJSON: "15" }),
	);
	const undo = await planChange(target, granted, result.undo, newer.version);
	expect(undo.previousValueJSON).toBe("15");
	await applyOrdinary(target, granted, undo.plan.id);
	const reverted = await settings(target, granted);
	expect(reverted.mailbox.items.some((x) => x.key === "server.calendarAlertMinutes")).toBe(false);
	const requested = await planChange(
		target,
		granted,
		{ op: "setting", key: "server.routingRules", valueJSON: "[]", state: reverted.mailbox.state },
		reverted.version,
	);
	expect(requested.confirmation).toBe(true);
	await expect(applyOrdinary(target, granted, requested.plan.id)).rejects.toThrow(/Approval/);
	const revoked = await d.plan(
		owner,
		{ op: "delegate", agent: "key:settings", role: "none" },
		reverted.version,
	);
	await d.apply("sam", revoked.id);
	await expect(settings(target, granted)).rejects.toThrow();
});
it("keeps the integration value out of plans, directory snapshots and settings", async () => {
	const d = directory(env),
		owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("missing owner");
	const secret = "simulated-approval-test-value";
	const plan = await d.plan(
		owner,
		{ op: "secret", key: "GOOGLE_OAUTH_CLIENT", remove: false },
		owner.version,
	);
	await d.apply(
		"sam",
		plan.id,
		JSON.stringify({
			web: {
				client_id: "test",
				client_secret: secret,
				redirect_uris: ["https://mail.test/admin/google/callback"],
			},
		}),
	);
	const snapshot = await env.BLOBS.get(await d.backup());
	expect(await snapshot?.text()).not.toContain(secret);
	const target = await mailbox(env, "sam", owner);
	expect(target.GOOGLE_OAUTH_CLIENT).toContain(secret);
	const state = await settings(target, owner);
	expect(JSON.stringify(state)).not.toContain(secret);
	expect(state).not.toHaveProperty("secrets");
	expect(state.server?.secrets).toEqual(["GOOGLE_OAUTH_CLIENT"]);
	const pending = await settings(
		{
			...target,
			CF_ACCESS_PROVISION_TOKEN: "",
			ACCESS_MCP_AUD: "mcp",
			CF_ACCESS_MCP_APP_ID: "app",
		},
		owner,
	);
	expect(pending.server).toMatchObject({ mcpAppConfigured: true, signOutEnabled: false });
});

it("replaces both relay fields in one server approval without exposing them to settings", async () => {
	const d = directory(env);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw Error("missing owner");
	const change = async (value?: string) => {
		const session = await d.human("sam@example.org", "sam-login");
		if (!session) throw Error("missing session");
		const plan = await d.plan(
			session,
			{ op: "secret", key: "PUSH_RELAY", remove: value === undefined },
			session.version,
		);
		await d.apply("sam", plan.id, value);
	};
	const pair = { url: "https://relay.example.test/v1/alerts", token: "sample-for-test" };
	await change(JSON.stringify(pair));
	const target = await mailbox(env, "sam", owner);
	expect(pushRoutes(target).relay).toBe(true);
	expect(relayConfig(target)).toEqual(pair);
	const listing = await settings(target, owner);
	expect(listing.server?.secrets).toContain("PUSH_RELAY");
	for (const value of Object.values(pair)) expect(JSON.stringify(listing)).not.toContain(value);
	for (const input of [
		"not JSON",
		JSON.stringify({ url: pair.url }),
		JSON.stringify({ ...pair, url: "http://example.test/v1/alerts" }),
		JSON.stringify({ ...pair, url: "https://example.test/wrong" }),
	])
		await expect(change(input)).rejects.toThrow(/publisher/);
	expect(relayConfig(await mailbox(env, "sam"))).toEqual(pair);
	const next = { url: "https://next.example.test/v1/alerts", token: "different-sample" };
	await change(JSON.stringify(next));
	expect(relayConfig(await mailbox(env, "sam"))).toEqual(next);
	await change();
	expect(pushRoutes(await mailbox(env, "sam")).relay).toBe(false);
	expect(relayConfig({ ...env, PUSH_RELAY_URL: pair.url, PUSH_RELAY_TOKEN: pair.token })).toEqual(
		pair,
	);
});

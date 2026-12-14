// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset } from "cloudflare:test";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { adminRoutes } from "../src/admin/routes";
import { googleRoutes } from "../src/google/routes";
import { directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";

it("shares the Google client but keeps connections, imports and calendars with each login", async () => {
	await reset();
	const d = directory(env);
	const signIn = async (id: string) => {
		const session = await d.human(`${id}@example.org`, `${id}-login`);
		if (!session) throw Error("Missing login");
		return session;
	};
	const owner = await signIn("sam");
	const plan = await d.plan(
		owner,
		{ op: "account", id: "lee", address: "lee@household.test", login: "lee@example.org" },
		owner.version,
	);
	await d.apply("sam", plan.id);
	const client = await d.plan(
		owner,
		{ op: "secret", key: "GOOGLE_OAUTH_CLIENT", remove: false },
		(await signIn("sam")).version,
	);
	await d.apply("sam", client.id, JSON.stringify({ clientId: "test", clientSecret: "synthetic" }));
	const member = await mailbox(
		{ ...env, GOOGLE_CALENDAR_OAUTH: "legacy" },
		"lee",
		await signIn("lee"),
	);
	expect(member.GOOGLE_CALENDAR_OAUTH).toBeFalsy();
	const admin = await mailbox(env, "sam", await signIn("sam"));

	// Exercise the account routes after login, with synthetic Google consent.
	const app = new Hono<{ Bindings: Env; Variables: { adminWho: string } }>();
	app.use("*", async (c, next) => {
		c.set("adminWho", `${c.env.ACCOUNT_ID}@example.org`);
		await next();
	});
	app.route("/", googleRoutes);
	app.route("/", adminRoutes);
	const post = (target: Env, path: string, input: unknown) =>
		app.request(`/admin/${path}`, { method: "POST", body: JSON.stringify(input) }, target);
	const read = async (target: Env, path: string) =>
		(await app.request(`/admin/${path}`, {}, target)).json();
	await accountStub(member).googleMember({
		kind: "connect",
		email: "lee@example.test",
		token: "synthetic",
		grant: { subject: "lee", purpose: "calendar", clientId: "test" },
	});
	const message = btoa("From: Sender <sender@example.test>\r\nSubject: Test\r\n\r\nHello\r\n");
	expect((await post(member, "google/takeout", { message })).status).toBe(200);
	expect(await read(member, "google/status")).toMatchObject({
		address: "lee@household.test",
		operator: false,
		enabled: true,
		calendar: [{ email: "lee@example.test" }],
		counts: [{ source: "takeout", count: 1 }],
	});
	expect(await read(admin, "google/status")).toMatchObject({
		address: "sam@household.test",
		operator: true,
		enabled: true,
		calendar: [],
		counts: [],
	});
	const { accounts } = await (await app.request("/admin/api/calendar", {}, member)).json<{
		accounts: { id: string }[];
	}>();
	const linkedId = accounts[0]?.id;
	expect(linkedId).toBeTruthy();
	for (const accountId of [undefined, linkedId]) {
		const response = await post(admin, "api/google-calendar", {
			googleCalendarId: "primary",
			accountId,
		});
		expect(response.status).toBe(400);
	}
	expect(await read(admin, "api/calendar")).toMatchObject({ mirrors: [] });
	for (const [self, other] of [
		[admin, member],
		[member, admin],
	] as const) {
		const name = `${self.ACCOUNT_ID} personal`;
		const result = await post(self, "api/calendars", { name, accountId: other.ACCOUNT_ID });
		expect(result.status).toBe(201);
		const created = expect.objectContaining({ name });
		expect(await read(self, "api/calendar")).toMatchObject({
			calendars: expect.arrayContaining([created]),
		});
		expect(await read(other, "api/calendar")).toMatchObject({
			calendars: expect.not.arrayContaining([created]),
		});
	}
});

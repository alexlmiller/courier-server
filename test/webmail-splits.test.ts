// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	type Args,
	CAP_CORE,
	CAP_MAIL,
	CAP_SETTINGS,
	CAP_TRIAGE,
	type Invocation,
} from "../src/jmap/protocol";
import { session } from "../src/jmap/routes";

import { starterSplits } from "../src/triage/splits";

const using = [CAP_CORE, CAP_MAIL, CAP_TRIAGE, CAP_SETTINGS];

async function call(object: string, method: string, args: Args = {}, caps = using): Promise<Args> {
	const result = await namedStub(env, object).jmap(
		{ using: caps, methodCalls: [[method, { accountId: env.ACCOUNT_ID, ...args }, "m"]] },
		{ kind: "owner" },
	);
	expect(result.status).toBe(200);
	const [name, body] = (JSON.parse(result.body) as { methodResponses: [Invocation] })
		.methodResponses[0];
	return { method: name, ...body };
}

async function seed(object: string, custom = true) {
	await call(object, "Mailbox/get"); // Bootstrap the account before seeding Inbox membership.
	if (custom) {
		const value = [
			...starterSplits().map((s) => ({ ...s, enabled: true })),
			...["dev", "pitches"].map((id) => ({
				id,
				name: id,
				rule: id === "dev" ? "category:dev" : "category:pitch",
				kind: "category",
				onlyHere: true,
				mac: "tab",
				iPhone: "stack",
				rollups: [],
			})),
		];
		expect(
			await call(object, "Setting/set", { create: { tabs: { key: "server.splits", value } } }),
		).toMatchObject({ created: { tabs: { id: expect.any(String) } } });
	}
	await runInDurableObject(namedStub(env, object), (_instance, state) => {
		const store = new Store(state.storage, env.ACCOUNT_ID);
		store.tx(() => {
			let time = 0;
			function add(
				id: string,
				thread: string,
				category?: string,
				important = false,
				role = "inbox",
			) {
				store.run(
					"INSERT INTO email (id, blob_id, thread_id, size, received_at, parsed) VALUES (?, 'b', ?, 1, ?, ?)",
					id,
					thread,
					++time,
					JSON.stringify({ headers: [], from: [], to: [], subject: "Test mail", preview: "" }),
				);
				store.run(
					"INSERT INTO email_mailbox (email_id, mailbox_id) SELECT ?, id FROM mailbox WHERE role = ?",
					id,
					role,
				);
				if (important) store.run("INSERT INTO email_keyword VALUES (?, '$important')", id);
				if (category)
					store.run(
						"INSERT INTO triage (email_id, importance, reason, category, rules_version) VALUES (?, 'normal', 'fixture', ?, 1)",
						id,
						category,
					);
				store.change("Email", id, "c");
			}
			add("legacy", "a", "alert");
			add("dev", "b", "dev");
			add("reply", "b");
			add("archived", "b", "marketing", true, "archive");
			add("priority", "c", "dev", true);
			add("newer", "c", "dev");
			add("sale", "d", "bulk");
			add("ticket", "e", "transactional");
			add("business", "f", "pitch");
			add("news", "g", "newsletter");
			add("old", "h");
			add("routing", "i", "travel");
		});
	});
}

describe("Inbox split queries", () => {
	it("advertises the account feature and requires triage for the method and nested filter", async () => {
		const account = session(env, "https://mail.test").accounts[env.ACCOUNT_ID];
		expect(account?.accountCapabilities[CAP_TRIAGE].inboxSplits).toBe(true);
		const object = "split-gating";
		const mail = [CAP_CORE, CAP_MAIL];
		expect(await call(object, "InboxSplit/get", {}, mail)).toMatchObject({
			method: "error",
			type: "unknownMethod",
		});
		const filter = { operator: "AND", conditions: [{ inSplit: "dev" }] };
		expect(await call(object, "Email/query", { filter }, mail)).toMatchObject({
			method: "error",
			type: "unsupportedFilter",
		});
		expect(await call(object, "Email/query", { filter: { inSplit: "unknown" } })).toMatchObject({
			method: "error",
			type: "invalidArguments",
		});
		expect(
			await call(object, "InboxSplit/get", {
				ids: ["important", "newsletters", "other"],
				properties: [],
			}),
		).toMatchObject({
			list: [{ id: "important" }, { id: "other" }],
			notFound: ["newsletters"],
		});
	});

	it("applies Important across Inbox messages before collapsing, counting and paging", async () => {
		const object = "split-paging";
		await seed(object);
		const query = (inSplit: string, args: Args = {}) =>
			call(object, "Email/query", {
				filter: { inSplit },
				collapseThreads: true,
				...args,
			});
		expect(await query("important")).toMatchObject({ ids: ["newer"] });
		expect(await query("dev", { collapseThreads: false })).toMatchObject({
			ids: ["reply", "dev", "legacy"],
		});
		expect(await query("dev", { limit: 1, calculateTotal: true })).toMatchObject({
			ids: ["reply"],
			total: 2,
		});
		expect(await query("dev", { anchor: "reply", anchorOffset: 1 })).toMatchObject({
			ids: ["legacy"],
			position: 1,
		});
		expect(await query("dev", { position: 1 })).toMatchObject({ ids: ["legacy"] });
		expect(await query("receipts")).toMatchObject({ ids: ["ticket"] });
		expect(await query("pitches")).toMatchObject({ ids: ["business"] });
		expect(await query("marketing")).toMatchObject({ ids: ["sale"] });
		expect(await query("other")).toMatchObject({ ids: ["routing", "old", "news"] });
	});

	it("tracks unread conversations across pages, including replies outside Inbox but excluding drafts", async () => {
		const object = "split-unread";
		await seed(object);
		const ids = ["important", "dev", "marketing", "other"];
		const tabs = () => call(object, "InboxSplit/get", { ids, properties: ["hasUnread"] });
		const flags = (...values: boolean[]) => ids.map((id, i) => ({ id, hasUnread: values[i] }));
		const seen = async (...emails: string[]) => {
			const result = await call(object, "Email/set", {
				update: Object.fromEntries(emails.map((id) => [id, { "keywords/$seen": true }])),
			});
			expect(result).toMatchObject({ method: "Email/set" });
			expect(result.notUpdated ?? {}).toEqual({});
		};
		const initial = await tabs();
		expect(initial.list).toEqual(flags(true, true, true, true));
		await seen("sale", "dev", "reply", "archived", "news", "old", "routing");
		// The only unread Dev thread is the second page. The other Dev messages
		// on priority's thread belong exclusively to Important.
		const next = await tabs();
		expect(next.state).not.toBe(initial.state);
		expect(next.list).toEqual(flags(true, true, false, false));
		await seen("legacy");
		expect((await tabs()).list).toEqual(flags(true, false, false, false));
		await call(object, "Email/set", { update: { archived: { "keywords/$seen": null } } });
		// An unread archive sibling affects the Dev tab but never assigns its own split.
		expect((await tabs()).list).toEqual(flags(true, true, false, false));
		await seen("priority", "newer");
		expect((await tabs()).list).toEqual(flags(false, true, false, false));
		await runInDurableObject(namedStub(env, object), (_instance, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.tx(() => {
				store.run("INSERT INTO email_keyword VALUES ('archived', '$draft')");
				store.change("Email", "archived", "u");
			});
		});
		expect((await tabs()).list).toEqual(flags(false, false, false, false));
	});

	it("reads custom tabs from server.splits and invalidates the split query when the setting changes", async () => {
		const object = "split-config";
		await seed(object, false);
		expect(await call(object, "InboxSplit/get")).toMatchObject({
			list: [{ id: "important" }, { id: "other" }],
		});
		const other = () => call(object, "Email/query", { filter: { inSplit: "other" } });
		const before = await other();
		expect(before.ids).toEqual(expect.arrayContaining(["sale", "ticket"]));
		const value = [
			{
				id: "trips",
				name: "Trips",
				rule: "category:travel",
				kind: "category",
				onlyHere: true,
				mac: "tab",
				iPhone: "stack",
			},
		];
		expect(
			await call(object, "Setting/set", { create: { tabs: { key: "server.splits", value } } }),
		).toMatchObject({ created: { tabs: { id: expect.any(String) } } });
		expect(await call(object, "InboxSplit/get")).toMatchObject({
			list: [
				{ id: "trips", name: "Trips", hasUnread: true },
				{ id: "other", name: "Other", hasUnread: true },
			],
		});
		expect(await call(object, "Email/query", { filter: { inSplit: "trips" } })).toMatchObject({
			ids: ["routing"],
		});
		const after = await other();
		expect(after.queryState).not.toBe(before.queryState);
		expect(after.ids).not.toContain("routing");
		expect(after.ids).toContain("priority");
	});
});

// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset } from "cloudflare:test";
import { expect, it } from "vitest";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { householdSession, multiRequest } from "../src/household/shared";
import { session } from "../src/jmap/routes";
import { mailboxes, message, page } from "../webmail/src/mail";
import { saveDraft, submit } from "../webmail/src/send";
import { inboxView, loadTabs } from "../webmail/src/tabs";
import { connect, senders } from "../webmail/src/transport";

async function setup() {
	await reset();
	const dir = directory(env);
	async function login(person: string) {
		const member = await dir.human(`${person}@example.org`, `subject-${person}`);
		if (!member) throw Error("Missing member");
		return member;
	}
	async function apply(action: Action) {
		const owner = await login("sam");
		await dir.apply("sam", (await dir.plan(owner, action, owner.version)).id);
	}
	await apply({
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	await apply({ op: "account", id: "family", address: "family@household.test" });
	await apply({ op: "share", member: "lee", account: "family", role: "organize" });
	await apply({ op: "share", member: "sam", account: "family", role: "send" });
	const browser = (person: string, expected?: string) =>
		connect(
			async (path, init) => {
				const scoped = await mailbox(env, person, await login(person));
				scoped.BASE_ENV = env;
				if (path === "/jmap/session")
					return Response.json(householdSession(session(scoped, env.PUBLIC_ORIGIN), scoped));
				expect(path).toBe("/jmap/api");
				const result = await multiRequest(scoped, JSON.parse(String(init?.body)), {
					kind: "owner",
				});
				expect(result.status).toBe(200);
				return new Response(result.body);
			},
			undefined,
			expected,
		);
	return { apply, browser };
}

it("keeps one shared tab next to personal splits and returns home when access is removed", async () => {
	const { apply, browser } = await setup();
	const owner = await browser("sam");
	const main = await loadTabs(owner);
	expect(main.tabs.map((tab) => tab.id)).toEqual(["important", "other", "@family"]);
	const family = owner.select("family");
	const shared = await loadTabs(family);
	expect(shared.tabs).toEqual(main.tabs);
	const active = inboxView(family, shared.tabs, shared.mailboxes, "important");
	expect(active).toEqual({ mailboxId: shared.mailboxes.find((box) => box.role === "inbox")?.id });
	await expect(page(family, active)).resolves.toMatchObject({ total: 0 });
	await apply({ op: "share", member: "sam", account: "family", role: "remove" });
	const next = await owner.discover();
	const updated = await loadTabs(next);
	expect(updated.tabs.map((tab) => tab.id)).toEqual(["important", "other"]);
	expect(inboxView(next, updated.tabs, updated.mailboxes, "@family")).toEqual({
		split: "important",
	});
});

it("pins the principal on sign-in, scopes every request and drops removed shares on rediscovery", async () => {
	const { apply, browser } = await setup();
	const owner = await browser("sam");
	expect(owner.shares).toEqual(["family"]);
	expect(owner.inboxSplits).toBe(true);
	expect(() => owner.select("lee")).toThrow(/access/);
	await expect(browser("lee", owner.primary)).rejects.toThrow(/original account/);
	const family = owner.select("family");
	expect(family.inboxSplits).toBe(false);
	expect(await family.call("Mailbox/get", { accountId: "sam" })).toMatchObject({
		accountId: "family",
	});
	await expect(family.call("InboxSplit/get")).rejects.toMatchObject({ type: "forbidden" });
	await expect(page(family, { split: "important" })).rejects.toMatchObject({
		type: "unsupportedFilter",
	});
	await apply({ op: "share", member: "sam", account: "family", role: "read" });
	const read = (await owner.discover()).select("family");
	expect(read.readOnly).toBe(true);
	expect(await senders(read)).toEqual({ identities: [], canSend: false });
	await expect(family.call("Email/set", { destroy: ["fake"] })).rejects.toMatchObject({
		type: "forbidden",
	});
	await apply({ op: "share", member: "sam", account: "family", role: "remove" });
	expect((await owner.discover()).shares).toEqual([]);
	await expect(mailboxes(family)).rejects.toMatchObject({ type: "accountNotFound" });
});

it("lets an organizer edit one shared draft with the same family key across members", async () => {
	const { apply, browser } = await setup();
	const organizer = (await browser("lee")).select("family");
	const sender = (await browser("sam")).select("family");
	const { identities, canSend } = await senders(organizer);
	expect(canSend).toBe(false);
	expect(identities.map((i) => i.email)).toEqual(["family@household.test"]);
	expect((await senders(sender)).canSend).toBe(false);
	await apply({ op: "sending", enabled: true });
	expect((await senders(sender)).canSend).toBe(true);
	expect((await senders(organizer)).canSend).toBe(false);
	const drafts = (await mailboxes(organizer)).find((m) => m.role === "drafts")?.id;
	if (!drafts || !identities[0]) throw new Error("Missing shared drafts or address");
	const draft = {
		identity: identities[0],
		subject: "Picnic",
		text: "At noon",
		to: [],
		cc: [],
		bcc: [],
		inReplyTo: [],
		references: [],
		attachments: [],
	};
	const first = await saveDraft(sender, drafts, draft);
	const original = await message(organizer, first.id);
	expect(original.messageId?.[0]).toMatch(
		/^courier\.[a-f0-9]{32}\.[a-f0-9]{12}\.[0-9]+@household\.test$/,
	);
	const next = await saveDraft(organizer, drafts, { ...draft, text: "At one" }, first.id);
	const revised = await message(sender, next.id);
	expect(revised.messageId?.[0]?.split(".")[1]).toBe(original.messageId?.[0]?.split(".")[1]);
	expect(revised.messageId?.[0]).not.toBe(original.messageId?.[0]);
	expect((await page(sender, { mailboxId: drafts })).emails.map((e) => e.id)).toEqual([next.id]);
	await expect(
		submit(organizer, next.id, drafts, "sent", { ...draft, to: [{ email: "pat@example.test" }] }),
	).rejects.toThrow(/cannot send/);
	const activity = await sender.call<{ list: { item: string; op: string }[] }>("Activity/query");
	expect(activity.list.filter((row) => row.item === first.id && row.op === "d")).toEqual([]);
	expect(activity.list.filter((row) => row.item === next.id)).toMatchObject([
		{ op: "c", detail: { draftReplaces: first.id } },
	]);
});

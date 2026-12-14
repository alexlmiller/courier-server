// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import type { Client } from "../webmail/src/client.js";
import {
	addNote,
	canRestore,
	keyword,
	label,
	mailboxes,
	message,
	move,
	notes,
	page,
	restoreToInbox,
	snooze,
	thread,
	undoArchive,
} from "../webmail/src/mail.js";
import { inboxView, loadTabs } from "../webmail/src/tabs.js";
import { testClient } from "./webmail-client";

async function fixture(name: string) {
	const client = await testClient();
	const boxes = await mailboxes(client);
	function box(role: string) {
		const mailbox = boxes.find((item) => item.role === role);
		if (!mailbox) throw new Error(`Missing test mailbox ${role}`);
		return mailbox.id;
	}
	const inbox = box("inbox");
	const base = {
		mailboxIds: { [inbox]: true },
		from: [{ email: `${name}@example.org`, name: "Reader" }],
		to: [{ email: "writer@example.org" }],
		subject: "Train schedule",
		textBody: [{ partId: "body", type: "text/plain" }],
		bodyValues: { body: { value: "Paris on Friday" } },
	};
	const sent = `train-${name}@example.org`;
	type Created = { id: string; threadId: string };
	const { created } = await client.call<{
		created: { first: Created; reply: Created; other: Created };
	}>("Email/set", {
		create: {
			first: {
				...base,
				receivedAt: "2025-02-01T12:00:00Z",
				messageId: [sent],
				keywords: { $important: true },
			},
			reply: {
				...base,
				receivedAt: "2025-02-02T12:00:00Z",
				keywords: { $seen: true },
				inReplyTo: [sent],
				references: [sent],
				replyTo: [{ email: "station@example.org" }],
				cc: [{ email: "tour@example.org" }],
				bcc: [{ email: "private@example.org" }],
				htmlBody: [{ partId: "html", type: "text/html" }],
				bodyValues: {
					...base.bodyValues,
					html: { value: '<b>Paris</b><img src="https://example.invalid/pixel">' },
				},
			},
			other: {
				...base,
				receivedAt: "2025-01-01T12:00:00Z",
				subject: "Grocery list",
				bodyValues: { body: { value: "Apples" } },
			},
		},
	});
	const { first, reply, other } = created;
	expect(reply.threadId).toBe(first.threadId);
	return { client, boxes, box, inbox, first, reply, other };
}

describe("webmail via JMAP", () => {
	it("opens Important without an aggregate Inbox tab and keeps all mail searchable", async () => {
		const { client, first, other } = await fixture("splits");
		const { tabs, mailboxes } = await loadTabs(client);
		expect(tabs.map((tab) => tab.name)).toEqual(["Important", "Other"]);
		const initial = inboxView(client, tabs, mailboxes);
		expect(initial).toEqual({ split: "important" });
		expect((await page(client, initial)).emails.map((e) => e.threadId)).toEqual([first.threadId]);
		const restored = inboxView(client, tabs, mailboxes, "other");
		expect(restored).toEqual({ split: "other" });
		expect((await page(client, restored)).emails.map((e) => e.id)).toEqual([other.id]);
		expect((await page(client, { search: "from:splits@example.org" })).total).toBe(2);
	});

	it("restores an available tab or falls back to Important, then the first configured split", async () => {
		const client = await testClient();
		const { tabs, mailboxes } = await loadTabs(client);
		const custom = { id: "trips", name: "Trips", hasUnread: false };
		const ordered = [custom, ...tabs];
		expect(inboxView(client, ordered, mailboxes, "gone")).toEqual({ split: "important" });
		expect(inboxView(client, ordered, mailboxes, "trips")).toEqual({ split: "trips" });
		const remaining = ordered.filter((tab) => tab.id !== "important");
		expect(inboxView(client, remaining, mailboxes, "important")).toEqual({ split: "trips" });
		expect(inboxView(client, remaining.slice(1), mailboxes)).toEqual({ split: "other" });
	});

	it("keeps a route to personal mail on servers without split support", async () => {
		const client = await testClient();
		const legacy: typeof client = { ...client, inboxSplits: false, select: () => legacy };
		const { tabs, mailboxes } = await loadTabs(legacy);
		expect(tabs).toMatchObject([{ accountId: client.primary, name: client.name }]);
		expect(inboxView(legacy, tabs, mailboxes)).toEqual({
			mailboxId: mailboxes.find((box) => box.role === "inbox")?.id,
		});
	});

	it("pages matching threads, searches the server and fetches MIME only when opened", async () => {
		const { client, inbox, first, reply, other } = await fixture("reader");
		const search = "from:reader@example.org";
		const { emails, total, threads } = await page(client, { search, mailboxId: inbox, limit: 1 });
		expect(total).toBe(2);
		expect(emails.map((e) => e.id)).toEqual([reply.id]);
		const conversation = threads.get(first.threadId);
		expect(conversation?.map((e) => e.id)).toEqual([first.id, reply.id]);
		expect(conversation?.[0]?.keywords.$important).toBe(true);
		expect(conversation?.[1]?.bodyValues).toBeUndefined();
		expect((await page(client, { search, mailboxId: inbox, position: 1 })).emails[0]?.id).toBe(
			other.id,
		);
		expect((await page(client, { search, filter: "important" })).emails[0]?.id).toBe(reply.id);
		expect((await page(client, { search, filter: "other" })).emails.map((e) => e.id)).toEqual([
			other.id,
		]);
		const matching = await page(client, {
			search: 'from:reader@example.org subject:"Train schedule" is:unread after:2025-01-15 Paris',
		});
		expect(matching.emails.map((e) => e.id)).toEqual([first.id]);
		expect((await page(client, { search: "from:reader@example.org has:attachment" })).total).toBe(
			0,
		);
		expect(client.inboxSplits).toBe(true);
		const split = await page(client, {
			split: "important",
			search,
			mailboxId: inbox,
			filter: "unread",
		});
		expect(split.emails.map((e) => e.id)).toEqual([first.id]);
		const opened = await message(client, reply.id);
		expect(opened).toMatchObject({
			replyTo: [{ email: "station@example.org" }],
			cc: [{ email: "tour@example.org" }],
			bcc: [{ email: "private@example.org" }],
			references: ["train-reader@example.org"],
			inReplyTo: ["train-reader@example.org"],
		});
		expect(Object.values(opened.bodyValues ?? {}).map((value) => value.value)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("Paris on Friday"),
				expect.stringContaining("example.invalid/pixel"),
			]),
		);
		await expect(message(client, "missing")).rejects.toThrow("no longer available");
	});

	it("loads a long thread in batches and keeps the actual search hit as the row", async () => {
		const ids = Array.from({ length: 1003 }, (_, i) => `e${i}`);
		const batches: number[] = [];
		const client: Client = {
			...(await testClient()),
			async call<T>(name: string, args: Record<string, unknown> = {}) {
				if (name === "Email/query") return { ids: ["e42"], total: 1 } as T;
				if (name === "Thread/get") return { list: [{ id: "t", emailIds: ids }] } as T;
				if (name !== "Email/get") throw new Error(name);
				const batch = args.ids as string[];
				batches.push(batch.length);
				// A few large messages exhaust the server's parse budget.
				if (batch.length > 300) throw Object.assign(new Error(), { type: "requestTooLarge" });
				return { list: batch.map((id) => ({ id, threadId: "t" })) } as T;
			},
		};
		const result = await page(client, { search: "needle" });
		expect(result.emails.map((e) => e.id)).toEqual(["e42"]);
		expect(result.threads.get("t")?.map((e) => e.id)).toEqual(ids);
		expect(Math.max(...batches)).toBeLessThanOrEqual(500);
		expect(batches.length).toBeLessThan(10);
	});

	it("finds uploaded attachments by filename and downloads the decoded part on demand", async () => {
		const downloads: { blob: Blob; name: string }[] = [];
		const client = await testClient((blob, name) => downloads.push({ blob, name }));
		const boxes = await mailboxes(client);
		const inbox = boxes.find((box) => box.role === "inbox");
		if (!inbox) throw new Error("Missing Inbox");
		const file = new File(["platform 2"], "itinerary.txt", { type: "text/plain" });
		const upload = await client.upload(file);
		const change = await client.call("Email/set", {
			create: {
				one: {
					from: [{ email: "agent@example.org" }],
					mailboxIds: { [inbox.id]: true },
					attachments: [{ blobId: upload.blobId, name: file.name, type: file.type }],
				},
			},
		});
		expect(change).toMatchObject({ created: { one: { id: expect.any(String) } } });
		const result = await page(client, { search: "itinerary has:attachment" });
		const row = result.emails[0];
		if (!row) throw new Error("Missing message");
		const part = (await message(client, row.id)).attachments?.[0];
		if (!part?.name) throw new Error("Missing attachment");
		expect(downloads).toHaveLength(0);
		await client.download(part.blobId, part.name);
		expect(downloads[0]?.name).toBe(file.name);
		expect(await downloads[0]?.blob.text()).toBe("platform 2");
	});

	it("updates actual memberships and keywords, preserving labels and surfacing per-item failures", async () => {
		const { client, boxes, box, inbox, first, reply } = await fixture("sorter");
		const load = () => thread(client, first.threadId);
		await keyword(client, await load(), "$flagged", true);
		expect((await load()).map((e) => !!e.keywords.$flagged)).toEqual([false, true]);
		await keyword(client, await load(), "$seen", true);
		expect((await load()).every((e) => e.keywords.$seen)).toBe(true);
		await keyword(client, await load(), "$flagged", false);
		expect((await page(client, { filter: "starred" })).total).toBe(0);
		const { created } = await client.call<{ created: { label: { id: string } } }>("Mailbox/set", {
			create: { label: { name: "Travel" } },
		});
		const id = created.label.id;
		await label(client, await load(), id, true);
		await move(client, await load(), boxes, "archive");
		expect((await message(client, reply.id)).mailboxIds).toEqual({
			[box("archive")]: true,
			[id]: true,
		});
		const latestBoxes = await mailboxes(client);
		const matched = await page(client, { mailboxId: id });
		await restoreToInbox(
			client,
			matched.emails,
			matched.threads,
			latestBoxes,
			latestBoxes.find((b) => b.id === id),
		);
		expect((await message(client, reply.id)).mailboxIds).toEqual({ [inbox]: true, [id]: true });
		await label(client, await load(), id, false);
		expect((await message(client, reply.id)).mailboxIds).toEqual({ [inbox]: true });
		await move(client, await load(), boxes, "junk");
		expect((await message(client, first.id)).keywords.$junk).toBe(true);
		const spam = await page(client, { mailboxId: box("junk"), search: "from:sorter@example.org" });
		await restoreToInbox(
			client,
			spam.emails,
			spam.threads,
			boxes,
			boxes.find((b) => b.role === "junk"),
		);
		expect((await message(client, first.id)).keywords.$notjunk).toBe(true);
		await move(client, await load(), boxes, "trash");
		expect((await message(client, first.id)).mailboxIds).toEqual({ [box("trash")]: true });
		await expect(label(client, await load(), "missing", true)).rejects.toThrow("invalidProperties");
	});

	it("restores only a search result and leaves its unrelated Spam sibling alone", async () => {
		const { client, boxes, box, inbox, first, reply } = await fixture("search");
		await move(client, [await message(client, first.id)], boxes, "junk");
		await move(client, [await message(client, reply.id)], boxes, "archive");
		const { emails, threads } = await page(client, { search: "from:search@example.org is:read" });
		expect(emails.map((e) => e.id)).toEqual([reply.id]);
		await restoreToInbox(client, emails, threads, boxes);
		expect((await message(client, reply.id)).mailboxIds).toEqual({ [inbox]: true });
		const spam = await message(client, first.id);
		expect(spam.mailboxIds).toEqual({ [box("junk")]: true });
		expect(spam.keywords.$junk).toBe(true);
		expect(canRestore({ ...spam, mailboxIds: { [box("sent")]: true } }, boxes)).toBe(false);
		expect(canRestore({ ...spam, keywords: { $draft: true } }, boxes)).toBe(false);
	});

	it("undoes only safe archive changes and keeps unrelated labels added later", async () => {
		const { client, boxes, box, inbox, first, reply } = await fixture("archive");
		const before = await thread(client, first.threadId);
		await move(client, before, boxes, "archive");
		await move(client, [await message(client, first.id)], boxes, "trash");
		const { created } = await client.call<{ created: { label: { id: string } } }>("Mailbox/set", {
			create: { label: { name: "Later" } },
		});
		const labelId = created.label.id;
		await label(client, [await message(client, reply.id)], labelId, true);
		await expect(undoArchive(client, before, boxes)).rejects.toThrow("left alone");
		expect((await message(client, first.id)).mailboxIds).toEqual({ [box("trash")]: true });
		expect((await message(client, reply.id)).mailboxIds).toEqual({
			[inbox]: true,
			[labelId]: true,
		});
	});

	it("batches large archive undos with a fresh state guard on every write", async () => {
		const { client, boxes, box, inbox, first } = await fixture("batch");
		const email = await message(client, first.id);
		const sizes: number[] = [];
		const simulated: Client = {
			...client,
			async call<T>(name: string, args: Record<string, unknown> = {}) {
				if (name === "Email/get") {
					const ids = args.ids as string[];
					expect(ids.length).toBeLessThanOrEqual(500);
					return {
						state: `s${sizes.length}`,
						list: ids.map((id) => ({ id, mailboxIds: { [box("archive")]: true }, keywords: {} })),
					} as T;
				}
				if (name !== "Email/set") throw new Error(name);
				expect(args.ifInState).toBe(`s${sizes.length}`);
				sizes.push(Object.keys(args.update as object).length);
				return {} as T;
			},
		};
		await undoArchive(
			simulated,
			Array.from({ length: 501 }, (_, i) => ({
				...email,
				id: `e${i}`,
				mailboxIds: { [inbox]: true },
			})),
			boxes,
		);
		expect(sizes).toEqual([500, 1]);
	});
	it("keeps private notes separate and lets the server schedule and end a snooze", async () => {
		const { client, inbox, first } = await fixture("sleeper");
		const threadId = first.threadId;
		await addNote(client, threadId, "Surprise party");
		expect(await notes(client, threadId)).toMatchObject([{ body: "Surprise party" }]);
		expect(JSON.stringify(await message(client, first.id))).not.toContain("Surprise party");
		await snooze(client, threadId, new Date(Date.now() + 60_000).toISOString());
		await snooze(client, threadId, new Date(Date.now() + 120_000).toISOString());
		expect((await message(client, first.id)).mailboxIds[inbox]).toBeUndefined();
		const boxes = await mailboxes(client);
		const snoozed = boxes.find((box) => box.role === "snoozed");
		if (!snoozed) throw new Error("Missing Snoozed");
		const pageOfMail = await page(client, { mailboxId: snoozed.id });
		await restoreToInbox(client, pageOfMail.emails, pageOfMail.threads, boxes, snoozed);
		expect((await message(client, first.id)).mailboxIds[inbox]).toBe(true);
	});
});

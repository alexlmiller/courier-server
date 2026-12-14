// SPDX-License-Identifier: AGPL-3.0-only
import {
	createExecutionContext,
	env,
	reset,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { rawKey, receiptBlobId, receiptKey, writeBlob } from "../src/account/blobs";
import { trainingSamples } from "../src/account/hybrid-train";
import { Store } from "../src/account/store";
import { accountStub, namedStub } from "../src/account/stub";
import { latestCheckpoint } from "../src/backup/checkpoint";
import { RETENTION_MS } from "../src/backup/retention";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";
import type { IngestMessage } from "../src/ingest/types";
import { CAP_CORE, CAP_MAIL } from "../src/jmap/protocol";

type Email = { id: string; subject: string; blobId: string; keywords: Record<string, boolean> };
const boxes = ["sam", "lee", "family"] as const;
type Box = (typeof boxes)[number];

async function configure() {
	const d = directory(env);
	async function apply(action: Action, person = "sam") {
		const member = await d.human(`${person}@example.org`, `subject-${person}`);
		if (!member) throw new Error("Missing test member");
		const plan = await d.plan(member, action, member.version);
		return d.apply(person, plan.id);
	}
	await apply({
		op: "account",
		id: "lee",
		address: "lee@household.test",
		login: "lee@example.org",
	});
	await apply({ op: "account", id: "family", address: "family@household.test" });
	await apply({ op: "alias", account: "lee", address: "orders@household.test", sendAs: false });
	await apply({ op: "routing", catchAll: null, plus: true });
	await apply({ op: "share", account: "family", member: "sam", role: "organize" });
	await apply({ op: "share", account: "family", member: "lee", role: "read" });
	await apply({ op: "clients", protocols: ["jmap"] });
	async function client(person: string) {
		const { password } = await apply(
			{ op: "password", name: "Fixture reader", protocols: ["jmap"] },
			person,
		);
		if (!password) throw new Error("Missing fixture app password");
		async function call(method: string, accountId: Box, args: Record<string, unknown> = {}) {
			const ctx = createExecutionContext();
			const response = await worker.fetch(
				new Request<unknown, IncomingRequestCfProperties<unknown>>(
					`${env.CLIENT_ORIGIN}/jmap/api`,
					{
						method: "POST",
						headers: { authorization: `Bearer ${password}`, "content-type": "application/json" },
						body: JSON.stringify({
							using: [CAP_CORE, CAP_MAIL],
							methodCalls: [[method, { accountId, ...args }, "c"]],
						}),
					},
				),
				env,
				ctx,
			);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			const result = await response.json<{
				methodResponses: [string, Record<string, unknown>, string][];
			}>();
			const first = result.methodResponses[0];
			if (!first) throw new Error("No method response");
			return first;
		}
		async function onlyMessage(box: Box): Promise<Email> {
			const [method, result] = await call("Email/query", box);
			expect(method).toBe("Email/query");
			expect(result.ids).toHaveLength(1);
			const [name, data] = await call("Email/get", box, {
				ids: result.ids,
				properties: ["id", "subject", "blobId", "keywords"],
			});
			expect(name).toBe("Email/get");
			const [message] = data.list as Email[];
			if (!message) throw new Error("No visible message");
			return message;
		}
		const flag = (box: Box, id: string, keyword: string) =>
			call("Email/set", box, { update: { [id]: { [`keywords/${keyword}`]: true } } });
		return { call, onlyMessage, flag };
	}
	return { sam: await client("sam"), lee: await client("lee") };
}

// Deliberately use the same visible recipient and Message-ID on every envelope.
function mime(subject: string) {
	return [
		"From: Robin <robin@example.test>",
		"To: sam@household.test",
		`Subject: ${subject}`,
		"Message-ID: <notice@example.test>",
		"Date: Wed, 02 Dec 2026 12:00:00 +0000",
		"Content-Type: text/plain; charset=utf-8",
		"",
		`Fixture ${subject}`,
		"",
	].join("\r\n");
}
async function receive(to: string, subject: string, queue: IngestMessage[]) {
	const bytes = new TextEncoder().encode(mime(subject));
	let rejection: string | undefined;
	const context = createExecutionContext();
	const routing = {
		...env,
		INGEST_QUEUE: {
			async send(body: IngestMessage) {
				queue.push(body);
			},
		},
	} as unknown as Env;
	await worker.email(
		{
			from: "robin@example.test",
			to,
			rawSize: bytes.length,
			raw: new Response(bytes).body,
			headers: new Headers({ "authentication-results": "mx.cloudflare.net; dmarc=pass" }),
			setReject(reason: string) {
				rejection = reason;
			},
			async forward() {
				throw new Error("No forwarding in this test");
			},
			async reply() {
				throw new Error("No replies in this test");
			},
		} as unknown as ForwardableEmailMessage,
		routing,
		context,
	);
	await waitOnExecutionContext(context);
	return rejection;
}
async function consume(queue: IngestMessage[]) {
	const acks: string[] = [],
		retries: string[] = [];
	const batch = {
		queue: "synthetic",
		messages: queue.map((body, i) => ({
			id: String(i),
			timestamp: new Date(),
			body,
			attempts: 1,
			ack: () => acks.push(body.receiptId),
			retry: () => retries.push(body.receiptId),
		})),
	} as unknown as MessageBatch<IngestMessage>;
	const ctx = createExecutionContext();
	await worker.queue(batch, env, ctx);
	await waitOnExecutionContext(ctx);
	expect(retries).toEqual([]);
	expect(acks).toEqual(queue.map((r) => r.receiptId));
}

beforeEach(async () => {
	await reset();
});
describe("Household mail delivery", () => {
	it("delivers by envelope through a mixed, redelivered queue and keeps each member’s own read state", async () => {
		const { sam, lee } = await configure();
		const queue: IngestMessage[] = [];
		expect(await receive("missing@household.test", "Undeliverable", queue)).toBe(
			"Unknown recipient",
		);
		expect(queue).toHaveLength(0);
		const targets = {
			sam: "sam@household.test",
			lee: "orders+books@household.test",
			family: "family@household.test",
		};
		for (const box of boxes) {
			expect(await receive(targets[box], box, queue)).toBeUndefined();
			const message = queue.at(-1);
			if (!message) throw new Error("Missing receipt");
			expect(message.accountId).toBe(box);
			const bucket = (await mailbox(env, box)).BLOBS;
			expect(await (await bucket.get(rawKey(message.receiptId)))?.text()).toBe(mime(box));
			expect(await (await bucket.get(receiptKey(message.receiptId)))?.json()).toMatchObject({
				...message,
				rcptTo: targets[box],
			});
			expect(await env.BLOBS.head(rawKey(message.receiptId))).toBeNull();
			for (const other of boxes)
				if (other !== box)
					expect(
						await (await mailbox(env, other)).BLOBS.head(rawKey(message.receiptId)),
					).toBeNull();
		}
		expect(queue).toHaveLength(3);
		expect((await sam.call("Email/query", "sam"))[1].ids).toEqual([]);
		await consume([...queue].reverse());
		await consume(queue);
		const personal = await sam.onlyMessage("sam");
		const other = await lee.onlyMessage("lee");
		const shared = await sam.onlyMessage("family");
		for (const [box, row] of [
			["sam", personal],
			["lee", other],
			["family", shared],
		] as const) {
			expect(row.subject).toBe(box);
			expect(row.keywords.$seen).toBeUndefined();
			const receipt = queue.find((q) => q.accountId === box);
			if (!receipt) throw new Error("No matching receipt");
			expect(row.blobId).toBe(receiptBlobId(receipt.receiptId));
		}
		expect(new Set([personal.id, other.id, shared.id]).size).toBe(3);
		expect((await sam.call("Email/get", "lee", { ids: [other.id] }))[1].type).toBe(
			"accountNotFound",
		);
		expect((await lee.call("Email/get", "lee", { ids: [personal.id] }))[1].notFound).toEqual([
			personal.id,
		]);
		expect((await sam.flag("family", shared.id, "$seen"))[1].updated).toHaveProperty(shared.id);
		expect((await sam.onlyMessage("family")).keywords.$seen).toBe(true);
		expect((await lee.onlyMessage("family")).keywords.$seen).toBeUndefined();
		expect((await lee.flag("family", shared.id, "$seen"))[1].updated).toHaveProperty(shared.id);
		expect((await lee.onlyMessage("family")).keywords.$seen).toBe(true);
		await runInDurableObject(
			env.ACCOUNT.get(accountStub(await mailbox(env, "family")).id),
			async (_instance, state) => {
				const store = new Store(state.storage, "family");
				expect(store.meta("spam_bayes_ham")).toBe("1");
				expect(trainingSamples(store, Date.now())).toHaveLength(1);
			},
		);
		expect((await lee.flag("lee", other.id, "$flagged"))[1].updated).toHaveProperty(other.id);
		expect((await lee.onlyMessage("lee")).keywords).toMatchObject({ $flagged: true });
		expect((await lee.onlyMessage("lee")).keywords.$seen).toBeUndefined();
		expect((await sam.onlyMessage("sam")).keywords).toEqual(personal.keywords);
		expect((await sam.onlyMessage("family")).keywords.$flagged).toBeUndefined();
	}, 20000);

	it("personalizes Inbox, Archive and flags for readers without granting edits to the common message", async () => {
		const { sam, lee } = await configure();
		const queue: IngestMessage[] = [];
		await receive("family@household.test", "Practice", queue);
		await consume(queue);
		const { id } = await sam.onlyMessage("family");
		type Client = typeof sam;
		async function folders(user: Client) {
			const result = await user.call("Mailbox/get", "family");
			expect(result[0]).toBe("Mailbox/get");
			const list = result[1].list as { id: string; role: string }[];
			return Object.fromEntries(list.map((row) => [row.role, row]));
		}
		const initial = await folders(lee);
		if (!initial.inbox || !initial.archive || !initial.trash) throw new Error("Missing mailboxes");
		const inbox = initial.inbox.id,
			archive = initial.archive.id;
		const move = (from: string, to: string) => ({
			[`mailboxIds/${from}`]: null,
			[`mailboxIds/${to}`]: true,
		});
		const patch = async (user: Client, value: Record<string, unknown>) =>
			(await user.call("Email/set", "family", { update: { [id]: value } }))[1];
		const match = async (user: Client, filter: Record<string, unknown>) => {
			const [method, result] = await user.call("Email/query", "family", {
				filter,
				collapseThreads: true,
				calculateTotal: true,
			});
			expect(method).toBe("Email/query");
			expect(result.total).toBe((result.ids as string[]).length);
			return result.ids;
		};
		expect(initial.inbox).toMatchObject({
			totalEmails: 1,
			unreadEmails: 1,
			totalThreads: 1,
			unreadThreads: 1,
			myRights: { maySetSeen: true, mayDelete: false, maySubmit: false },
		});
		const sinceState = (await lee.call("Email/get", "family", { ids: [] }))[1].state;
		const dismiss = move(inbox, archive);
		expect(
			(await patch(lee, { ...dismiss, "keywords/$seen": true, "keywords/$answered": true }))
				.notUpdated,
		).toMatchObject({ [id]: { type: "forbidden" } });
		expect((await patch(lee, move(inbox, initial.trash.id))).notUpdated).toMatchObject({
			[id]: { type: "forbidden" },
		});
		expect((await lee.call("Email/set", "family", { destroy: [id] }))[1].type).toBe("forbidden");
		expect((await lee.call("Email/get", "family", { ids: [] }))[1].state).toBe(sinceState);
		expect(
			(await patch(lee, { ...dismiss, "keywords/$Seen": true, "keywords/$flagged": true })).updated,
		).toHaveProperty(id);
		expect((await lee.call("Email/changes", "family", { sinceState }))[1].updated).toEqual([id]);
		const view = await folders(lee);
		expect(view.inbox).toMatchObject({
			totalEmails: 0,
			unreadEmails: 0,
			totalThreads: 0,
			unreadThreads: 0,
		});
		expect(view.archive).toMatchObject({
			totalEmails: 1,
			unreadEmails: 0,
			totalThreads: 1,
			unreadThreads: 0,
		});
		expect((await folders(sam)).inbox).toMatchObject({
			totalEmails: 1,
			unreadEmails: 1,
			totalThreads: 1,
			unreadThreads: 1,
		});
		expect(
			(await lee.call("Email/get", "family", { ids: [id], properties: ["mailboxIds"] }))[1].list,
		).toEqual([{ id, mailboxIds: { [archive]: true } }]);
		expect(
			await match(lee, {
				inMailbox: archive,
				hasKeyword: "$SEEN",
				allInThreadHaveKeyword: "$flagged",
			}),
		).toEqual([id]);
		expect(await match(lee, { inMailboxOtherThan: [archive] })).toEqual([]);
		expect(await match(lee, { inMailbox: inbox })).toEqual([]);
		expect(
			await match(sam, {
				inMailbox: inbox,
				notKeyword: "$seen",
				noneInThreadHaveKeyword: "$flagged",
			}),
		).toEqual([id]);
		expect(await match(sam, { inMailbox: archive })).toEqual([]);
		expect(await match(sam, { someInThreadHaveKeyword: "$flagged" })).toEqual([]);
		// The organizer's labels stay shared while their star stays their own.
		expect(
			(await patch(sam, { "keywords/team": true, "keywords/$flagged": true })).updated,
		).toHaveProperty(id);
		expect((await lee.onlyMessage("family")).keywords).toMatchObject({
			team: true,
			$seen: true,
			$flagged: true,
		});
		expect(
			(
				await patch(lee, {
					...move(archive, inbox),
					"keywords/$seen": null,
					"keywords/$flagged": null,
				})
			).updated,
		).toHaveProperty(id);
		expect(await match(lee, { inMailbox: inbox, notKeyword: "$seen", hasKeyword: "team" })).toEqual(
			[id],
		);
		expect(await match(lee, { someInThreadHaveKeyword: "$flagged" })).toEqual([]);
		expect(await match(sam, { someInThreadHaveKeyword: "$flagged" })).toEqual([id]);
		expect((await folders(lee)).archive).toMatchObject({ totalEmails: 0, unreadEmails: 0 });
	}, 20000);

	it("starts each personal and shared mailbox with local sorting and no saved split overrides", async () => {
		await configure();
		for (const box of boxes) {
			const initial = await accountStub(await mailbox(env, box)).sortingAdmin();
			expect(initial).toMatchObject({ starterVersion: 1, settingId: null, aiEnabled: false });
			expect(initial.splits.map(({ id, enabled }) => [id, enabled])).toEqual([
				["important", true],
				["marketing", false],
				["receipts", false],
			]);
		}
	});

	it("restores each mailbox from its own checkpoint and journal under the same drill name", async () => {
		const { sam, lee } = await configure();
		const queue: IngestMessage[] = [];
		for (const box of boxes) await receive(`${box}@household.test`, box, queue);
		await consume(queue);
		for (const box of boxes) {
			const scope = await mailbox(env, box);
			const live = accountStub(scope);
			const { epoch, replica, shipped } = await live.backup();
			expect(replica).toMatchObject({ epoch, applied: shipped });
			const manifest = await latestCheckpoint(scope.BLOBS, epoch, undefined, scope.BACKUP_HMAC_KEY);
			expect(manifest?.accountId).toBe(box);
			const page = manifest?.files.find((f) => f.table === "email");
			if (!page) throw new Error("No email table in checkpoint");
			expect(page.rows).toBe(1);
			expect(await scope.BLOBS.head(page.key)).not.toBeNull();
			for (const sibling of boxes)
				if (sibling !== box)
					expect(await (await mailbox(env, sibling)).BLOBS.head(page.key)).toBeNull();
			// A flag change after the first snapshot must also survive journal replay.
			const reader = box === "lee" ? lee : sam;
			const item = await reader.onlyMessage(box);
			expect((await reader.flag(box, item.id, "$seen"))[1].updated).toHaveProperty(item.id);
			const advanced = await live.backup();
			expect(advanced.shipped).toBeGreaterThan(shipped);
			expect(advanced.replica).toMatchObject({ epoch, applied: advanced.shipped });
			const stored = (await live.backupStatus(true)).digest;
			const clone = namedStub(scope, "household-drill");
			const result = await clone.restore({ self: "household-drill", epoch, finalize: false });
			expect(result.applied).toBe(advanced.shipped);
			expect((await clone.backupStatus(true)).digest).toEqual(stored);
		}
	}, 30000);

	it("resumes a confirmed shared restore after an interrupted directory handoff", async () => {
		const { sam, lee } = await configure();
		const queue: IngestMessage[] = [];
		await receive("family@household.test", "family", queue);
		await consume(queue);
		const d = directory(env);
		const scope = await mailbox(env, "family");
		const live = accountStub(scope);
		const { epoch } = await live.backup();
		const copy = namedStub(scope, "family-copy");
		await copy.restore({ self: "family-copy", epoch });
		await copy.checkActivatable();
		const owner = await d.human("sam@example.org", "subject-sam");
		if (!owner) throw new Error("no operator");
		const plan = await d.plan(
			owner,
			{ op: "activate", account: "family", target: "family-copy" },
			owner.version,
		);
		await d.apply("sam", plan.id);
		expect((await d.transition())?.id).toBe(plan.id);
		await live.fence("family-copy");
		const activation = await copy.activate([], plan.id);
		// The old writer is fenced, but the directory still points there until the retry.
		await live.fence("family-copy");
		expect((await copy.activate([], plan.id)).epoch).toBe(activation.epoch);
		await d.switched(plan.id);
		expect(await d.transition()).toBeNull();
		expect((await mailbox(env, "family")).ACCOUNT_OBJECT).toBe("family-copy");
		expect((await mailbox(env, "sam")).ACCOUNT_OBJECT).toBe("sam");
		const shared = await sam.onlyMessage("family");
		await sam.flag("family", shared.id, "$seen");
		expect((await sam.onlyMessage("family")).keywords.$seen).toBe(true);
		expect((await lee.onlyMessage("family")).keywords.$seen).toBeUndefined();
	}, 30000);

	it("collects only the expired account's copy of identical upload bytes", async () => {
		await configure();
		const queue: IngestMessage[] = [];
		for (const box of boxes) await receive(`${box}@household.test`, box, queue);
		await consume(queue);
		const a = await mailbox(env, "sam"),
			b = await mailbox(env, "lee");
		const bytes = new TextEncoder().encode("Identical synthetic upload");
		const blob = await writeBlob(a.BLOBS, bytes);
		expect(await writeBlob(b.BLOBS, bytes)).toBe(blob);
		for (const box of [a, b])
			await accountStub(box).registerUpload(blob, "text/plain", bytes.length);
		const now = Date.now(),
			key = `blob/${blob.slice(1)}`;
		expect((await accountStub(a).gc(now + 2 * 86400000)).expiredUploads).toBe(1);
		// Retention needs a genuine signed checkpoint made after expiration.
		await accountStub(a).backup();
		expect((await accountStub(a).gc(now + RETENTION_MS + 4 * 86400000)).deleted).toContain(blob);
		expect(await a.BLOBS.head(key)).toBeNull();
		expect(await (await b.BLOBS.get(key))?.text()).toBe("Identical synthetic upload");
		for (const item of queue)
			expect(
				await (await mailbox(env, item.accountId)).BLOBS.head(rawKey(item.receiptId)),
			).not.toBeNull();
	}, 30000);
});

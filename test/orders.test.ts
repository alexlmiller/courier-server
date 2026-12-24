// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { acceptMessage } from "../src/ingest/accept";
import { CAP_CORE, CAP_MAIL, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import type { OrderEvidence } from "../src/triage/order-extract";
import { projectOrder, saveOrder } from "../src/triage/orders";
import { readerCards } from "../webmail/src/cards";

const merchant = "orders@store.test";
const carrier = "updates@usps.com";
const tracking = "9400000000000000000000";
const second = "9400000000000000000001";
const confirm = "Order #AB-123 confirmed";
const shipped = "Part of your order #AB-123 shipped";
const body = (n: string) =>
	`2 items\r\nUSPS tracking number: ${n}\r\nEstimated delivery: Tuesday, March 12`;
async function deliver(name: string, from: string, subject: string, text: string) {
	const bytes = new TextEncoder().encode(
		[
			`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=${from.split("@")[1]}`,
			`From: Test Shop <${from}>`,
			"To: alex@household.test",
			`Subject: ${subject}`,
			`Message-ID: <${crypto.randomUUID()}@store.test>`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			text,
			"",
		].join("\r\n"),
	);
	const r = await acceptMessage(env, bytes, {
		mailFrom: from,
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const id = (await namedStub(env, name).ingest(r.receiptId, parseEmail(bytes))).emailId;
	if (!id) throw new Error("missing delivery");
	return id;
}
async function call(name: string, method: string, args: Record<string, unknown>) {
	const r = await namedStub(env, name).jmap(
		{
			using: [CAP_CORE, CAP_MAIL, CAP_TRIAGE],
			methodCalls: [[method, { accountId: "alex", ...args }, "a"]],
		},
		{ kind: "owner" },
	);
	const result = JSON.parse(r.body).methodResponses[0];
	expect(result[0], JSON.stringify(result[1])).toBe(method);
	return result[1];
}
async function get(name: string, ...ids: string[]) {
	return call(name, "Email/get", {
		ids,
		properties: ["id", "threadId", "triage", "mailboxIds", "keywords"],
	});
}
async function move(name: string, ids: string[], role: string) {
	const m = (await call(name, "Mailbox/get", { ids: null })).list.find(
		(x: { role: string }) => x.role === role,
	);
	const result = await call(name, "Email/set", {
		update: Object.fromEntries(ids.map((id) => [id, { mailboxIds: { [m.id]: true } }])),
	});
	expect(Object.keys(result.updated).sort()).toEqual([...ids].sort());
	return m.id;
}
describe("Order history across JMAP conversations", () => {
	beforeEach(async () => {
		await reset();
	});
	it("publishes a single order, partial progress and real statuses regardless of read state", async () => {
		const name = "alex";
		const a = await deliver(
			name,
			merchant,
			confirm,
			"4 items\r\nItems: Cotton towels\r\nOrder total: $64.50",
		);
		const initial = await get(name, a);
		expect(initial.list[0].triage.order).toMatchObject({
			orderNumber: "AB-123",
			status: "confirmed",
			total: "$64.50",
			itemCount: 4,
		});
		const b = await deliver(name, merchant, shipped, body(tracking));
		expect((await get(name, a)).list[0].triage.order.status).toBe("partiallyShipped");
		const c = await deliver(name, merchant, shipped, body(second));
		const d = await deliver(
			name,
			carrier,
			"Your package was delivered",
			`Tracking number: ${tracking}`,
		);
		const { list } = await get(name, a, b, c, d);
		const order = list[0].triage.order;
		expect(order.id).toBe(initial.list[0].triage.order.id);
		expect(order.version).toBeGreaterThan(initial.list[0].triage.order.version);
		expect(order.status).toBe("partiallyDelivered");
		expect(order.messages).toHaveLength(4);
		expect(order.shipments).toMatchObject([
			{ tracking, status: "delivered" },
			{ tracking: second, status: "shipped" },
		]);
		expect(
			new Set(order.messages.map((m: { threadId: string }) => m.threadId)).size,
		).toBeGreaterThan(1);
		for (const email of list) expect(email.triage.order).toEqual(order);
		expect(readerCards(list[0])).toMatchObject([
			{ kind: "order", order: { status: { text: "Partially delivered" } } },
		]);
		const changes = await call(name, "Email/changes", { sinceState: initial.state });
		expect(changes.updated).toContain(a);
		await call(name, "Email/set", { update: { [d]: { "keywords/$seen": true } } });
		expect((await get(name, a)).list[0].triage.order).toEqual(order);
		const archive = await move(name, [a, b, c, d], "archive");
		const e = await deliver(
			name,
			carrier,
			"Your package was delivered",
			`Tracking number: ${second}`,
		);
		const reopened = await get(name, e, a);
		expect(reopened.list[0].triage.order).toMatchObject({ id: order.id, status: "delivered" });
		expect(reopened.list[1].mailboxIds).toEqual({ [archive]: true });
		expect(reopened.list[0].mailboxIds[archive]).toBeUndefined();
		expect(reopened.list[0].keywords.$seen).toBeUndefined();
	});
	it("relinks carrier-first arrivals, splits ambiguous tracking claims and forgets deleted evidence", async () => {
		const name = "alex";
		const p = await deliver(
			name,
			carrier,
			"Your package is out for delivery",
			`Tracking number: ${tracking}`,
		);
		const standalone = (await get(name, p)).list[0].triage.order;
		expect(standalone).toMatchObject({ shipmentOnly: true, status: "outForDelivery" });
		const a = await deliver(name, merchant, shipped, body(tracking));
		const joined = (await get(name, p)).list[0].triage.order;
		expect(joined.orderNumber).toBe("AB-123");
		expect(joined.messages).toHaveLength(2);
		const b = await deliver(name, "orders@another.test", shipped, body(tracking));
		const split = (await get(name, p, a, b)).list;
		for (const email of split) expect(email.triage.order.messages).toHaveLength(1);
		expect(split[0].triage.order.id).toBe(standalone.id);
		expect(split[2].triage.order.id).not.toBe(joined.id);
		await call(name, "Email/set", { destroy: [b] });
		expect((await get(name, p)).list[0].triage.order.id).toBe(joined.id);
		await move(name, [p], "junk");
		const junk = await get(name, p, a);
		expect(junk.list[0].triage?.order).toBeUndefined();
		expect(junk.list[1].triage.order.messages).toHaveLength(1);
		await move(name, [p], "inbox");
		await move(name, [a], "trash");
		const trashed = await get(name, p);
		expect(trashed.list[0].triage.order.messages).toHaveLength(2);
		await call(name, "Email/set", { destroy: [a] });
		const survivor = (await get(name, p)).list[0].triage.order;
		expect(survivor.id).toBe(standalone.id);
		expect(survivor.messages).toHaveLength(1);
		expect(JSON.stringify(survivor)).not.toContain("AB-123");
		expect((await call(name, "Email/changes", { sinceState: trashed.state })).updated).toContain(p);
	});
	it("uses the exact shop and unique tracker when a later store message omits its order number", async () => {
		const name = "alex";
		const a = await deliver(name, merchant, "Order #AB-123 shipped", body(tracking));
		const p = await deliver(name, carrier, "Your package is out for delivery", body(tracking));
		const b = await deliver(name, merchant, "Your package was delivered", body(tracking));
		const joined = (await get(name, a, p, b)).list;
		for (const email of joined) {
			expect(email.triage.order.messages).toHaveLength(3);
			expect(email.triage.order.status).toBe("delivered");
		}
		const c = await deliver(name, merchant, "Order #AB-456 shipped", body(tracking));
		for (const email of (await get(name, a, p, b, c)).list)
			expect(email.triage.order.messages).toHaveLength(1);
		await call(name, "Email/set", { destroy: [c] });
		expect((await get(name, b)).list[0].triage.order.messages).toHaveLength(3);
	});
	it("backfills Archive and Trash without touching disposition or unrelated mail", async () => {
		const name = "alex";
		const a = await deliver(name, merchant, confirm, "4 items");
		const b = await deliver(name, merchant, shipped, body(tracking));
		const invoice = await deliver(name, merchant, "Your monthly invoice", "Invoice ID: 23423");
		const archive = await move(name, [a], "archive");
		const trash = await move(name, [b], "trash");
		const stub = namedStub(env, name);
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => {
				saveOrder(store, a, null);
				saveOrder(store, b, null);
				store.enqueueJob("order-history", Date.now(), {
					since: Date.now() - 30 * 86400000,
					after: 0,
					last: 10000,
				});
			});
		});
		const before = await get(name, a, b);
		expect(before.list[0].triage.order).toBeUndefined();
		await stub.tick();
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(store.all("SELECT state,last_error FROM job WHERE kind='order-history'")).toEqual([
				{ state: "done", last_error: null },
			]);
		});
		const { list } = await get(name, a, b, invoice);
		expect(list[0].triage.order.messages).toHaveLength(2);
		expect(list[0].keywords).toEqual(before.list[0].keywords);
		expect(list[0].mailboxIds).toEqual({ [archive]: true });
		expect(list[1].mailboxIds).toEqual({ [trash]: true });
		expect(list[2].triage.order).toBeUndefined();
	});
});

function project(...events: OrderEvidence[]) {
	return projectOrder(
		"id",
		1,
		events.map((evidence, i) => ({
			evidence,
			emailId: String(i),
			threadId: "thread",
			subject: "",
			receivedAt: "",
			sender: "",
		})),
	);
}
it("keeps conflicting estimates, ignores stale regressions, and separates partial refunds", () => {
	const s = { carrier: "USPS", tracking };
	const purchase: OrderEvidence = {
		status: "confirmed",
		orderNumber: "A1234",
		shipments: [],
		total: "$34.20",
	};
	const dispatched: OrderEvidence = { status: "shipped", shipments: [s], eta: "Friday" };
	const delivered: OrderEvidence = { status: "delivered", shipments: [s] };
	const order = project(purchase, dispatched, { status: "delayed", shipments: [s], eta: "Monday" });
	expect(order.status).toBe("delayed");
	expect(order.shipments[0]?.estimates).toEqual(["Friday", "Monday"]);
	expect(project(purchase, delivered, dispatched).status).toBe("delivered");
	expect(
		project(purchase, delivered, { status: "refunded", partial: true, shipments: [] }).status,
	).toBe("delivered");
	expect(project(purchase, delivered, { status: "refunded", shipments: [] }).status).toBe(
		"refunded",
	);
});

it("reconciles late merchant and carrier notices for a single parcel without guessing for two", () => {
	const shipped: OrderEvidence = { status: "shipped", shipments: [{ carrier: "USPS", tracking }] };
	const noTracker: OrderEvidence = { status: "delivered", shipments: [] };
	const delivered = project(shipped, noTracker);
	expect(delivered.status).toBe("delivered");
	expect(delivered.shipments[0]?.status).toBe("delivered");
	expect(
		project({ status: "delayed", shipments: [] }, { ...shipped, status: "delivered" }).status,
	).toBe("delivered");
	expect(project({ status: "cancelled", partial: true, shipments: [] }, shipped).status).toBe(
		"shipped",
	);
	expect(
		project(shipped, { ...shipped, shipments: [{ carrier: "USPS", tracking: second }] }, noTracker)
			.status,
	).not.toBe("delivered");
});

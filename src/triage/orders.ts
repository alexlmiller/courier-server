// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../account/store";
import { type OrderEvidence, type OrderStatus, trackingUrl } from "./order-extract";

// Never join on a subject, sender display name, price, delivery date or thread.
// Merchant claims stay distinct even if a tracking number has been reused.
const trackingKey = (s: { carrier: string; tracking: string }) => `p:${s.carrier}:${s.tracking}`;
function identity(emailId: string, e: OrderEvidence): string {
	if (e.merchantKey && e.orderNumber) return `o:${e.merchantKey}:${e.orderNumber}`;
	if (!e.merchantKey && e.shipments.length === 1 && e.shipments[0])
		return trackingKey(e.shipments[0]);
	// Ambiguous references are scoped to this shipment, never a bridge between orders.
	const s = e.shipments[0];
	return e.merchantKey && !e.possibleOrders?.length && s && e.shipments.length === 1
		? `s:${e.merchantKey}:${trackingKey(s)}`
		: `m:${emailId}`;
}

type Stored = { base_id: string; group_id: string | null; evidence: string };
const MAX_MESSAGES = 48;
const existing = (store: Store, id: string) =>
	store.one<Stored>("SELECT base_id,group_id,evidence FROM order_evidence WHERE email_id=?", id);

function eligible(store: Store, id: string) {
	return !!store.one(
		`SELECT 1 FROM email e LEFT JOIN triage t ON t.email_id=e.id
		WHERE e.id=? AND e.duplicate_of IS NULL AND coalesce(t.sensitive,0)=0
		AND NOT EXISTS (SELECT 1 FROM email_keyword WHERE email_id=e.id AND keyword IN ('$junk','$draft'))
		AND NOT EXISTS (SELECT 1 FROM email_mailbox em JOIN mailbox m ON m.id=em.mailbox_id
			WHERE em.email_id=e.id AND m.role IN ('junk','drafts','sent'))`,
		id,
	);
}

/** Only a numbered order can absorb a shipment from the same shop. Treat an
 * ambiguous merchant reference as its own claim. It can never join two orders. */
function reconcileTracking(store: Store, key: string, dirty: Set<string>) {
	const rows = store.all<{ base_id: string; group_id: string }>(
		`
		SELECT DISTINCT e.base_id,e.group_id FROM order_tracking t JOIN order_evidence e
		ON e.email_id=t.email_id WHERE t.tracking_key=?`,
		key,
	);
	const claims = new Map<string, string | null>();
	for (const { base_id: base } of rows) {
		if (!base.startsWith("o:")) continue;
		const shop = base.slice(2, base.lastIndexOf(":"));
		const shipment = `s:${shop}:${key}`;
		claims.set(shipment, claims.has(shipment) ? null : base);
	}
	const owners = new Set<string>();
	const assignments = new Map<string, string>();
	for (const { base_id: base } of rows) {
		if (base === key) continue;
		const owner = claims.get(base) ?? base;
		owners.add(owner);
		assignments.set(base, owner);
	}
	const [owner] = owners;
	assignments.set(key, owners.size === 1 && owner ? owner : key);
	for (const { base_id: base, group_id: group } of rows) {
		const next = assignments.get(base);
		if (!next || group === next) continue;
		dirty.add(group);
		dirty.add(next);
		store.run(
			`UPDATE order_evidence SET group_id=? WHERE base_id=? AND email_id IN
			(SELECT email_id FROM order_tracking WHERE tracking_key=?)`,
			next,
			base,
			key,
		);
	}
}

// Invoked in the same transaction as ingest, reclassification, move or destroy.
// Re-evaluate carrier rows on both sides of a change. No transitive joins.
export function saveOrder(
	store: Store,
	id: string,
	evidence: OrderEvidence | null,
	action: "create" | "update" | "destroy" = "update",
) {
	if (store.policy.shared) return;
	const old = existing(store, id);
	if (!old && !evidence) return;
	const enabled = !!evidence && eligible(store, id);
	const json = JSON.stringify(evidence);
	if (old && old.evidence === json && (old.group_id !== null) === enabled) return;
	const dirty = new Set<string>();
	const keys = new Set<string>();
	if (old) {
		if (old.group_id) dirty.add(old.group_id);
		for (const s of (JSON.parse(old.evidence) as OrderEvidence).shipments) keys.add(trackingKey(s));
		store.run("DELETE FROM order_tracking WHERE email_id=?", id);
		store.run("DELETE FROM order_evidence WHERE email_id=?", id);
	}
	if (evidence) {
		const base = identity(id, evidence);
		store.run(
			"INSERT INTO order_evidence(email_id,base_id,group_id,evidence) VALUES(?,?,?,?)",
			id,
			base,
			enabled ? base : null,
			json,
		);
		if (enabled) {
			dirty.add(base);
			for (const s of evidence.shipments) {
				const key = trackingKey(s);
				keys.add(key);
				store.run(
					"INSERT OR IGNORE INTO order_tracking(tracking_key,email_id) VALUES(?,?)",
					key,
					id,
				);
			}
		}
	}
	for (const key of keys) reconcileTracking(store, key, dirty);
	// Changing a projection changes Email/get for each sibling, across threads.
	if (action === "update") store.change("Email", id, "u");
	for (const group of dirty) {
		const members = store.all<{ email_id: string }>(
			"SELECT email_id FROM order_evidence WHERE group_id=? LIMIT ?",
			group,
			MAX_MESSAGES + 1,
		);
		// A large group falls back to normal mail. A single tracking link can
		// push several members across the boundary in either direction.
		const overflow = members.length > MAX_MESSAGES;
		const changed = overflow
			? store.all<{ email_id: string }>(
					"SELECT email_id FROM order_evidence WHERE group_id=? AND version>0",
					group,
				)
			: members;
		for (const m of changed) if (m.email_id !== id) store.change("Email", m.email_id, "u");
		if (overflow) {
			if (changed.length)
				store.run("UPDATE order_evidence SET version=0 WHERE group_id=? AND version>0", group);
		} else if (members.length) {
			store.run(
				"UPDATE order_evidence SET version=? WHERE group_id=?",
				store.maxSeq("Email"),
				group,
			);
		}
	}
}

export function refreshOrderEligibility(store: Store, id: string) {
	const row = existing(store, id);
	if (row) saveOrder(store, id, JSON.parse(row.evidence));
}

type Status = OrderStatus | "partiallyShipped" | "partiallyDelivered" | "partiallyCancelled";
type Observation = {
	emailId: string;
	threadId: string;
	receivedAt: string;
	subject: string;
	sender: string;
	evidence: OrderEvidence;
};
const progress: OrderStatus[] = [
	"unknown",
	"confirmed",
	"processing",
	"shipped",
	"inTransit",
	"outForDelivery",
	"delivered",
];
const terminal: OrderStatus[] = ["returnRequested", "returned", "refunded"];
const issues: OrderStatus[] = ["actionRequired", "deliveryFailed", "delayed"];
function advance(previous: OrderStatus, next: OrderStatus): OrderStatus {
	if (next === "unknown" || next === previous) return previous;
	if (terminal.includes(previous) || terminal.includes(next))
		return terminal.indexOf(next) > terminal.indexOf(previous) ? next : previous;
	if (previous === "cancelled" || next === "cancelled") return "cancelled";
	if (previous === "delivered") return previous;
	if (issues.includes(next) || next === "readyForPickup") return next;
	if (issues.includes(previous) || previous === "readyForPickup")
		return progress.indexOf(next) >= progress.indexOf("inTransit") ? next : previous;
	return progress.indexOf(next) > progress.indexOf(previous) ? next : previous;
}

type Package = {
	carrier: string;
	tracking: string;
	status: OrderStatus;
	estimates: string[];
	eta?: string;
	trackingUrl?: string;
	itemSummary?: string;
	itemCount?: number;
};
function recordEstimate(p: Package, eta: string) {
	if (!p.estimates.includes(eta)) p.estimates.push(eta);
	p.eta = eta;
}

function combinedStatus(
	whole: OrderStatus,
	packages: Package[],
	partial: boolean,
	partialCancellation: boolean,
): Status {
	if (terminal.includes(whole) || whole === "cancelled") return whole;
	const states = packages.map((s) => s.status);
	const issue = issues.find((status) => states.includes(status) || whole === status);
	if (issue) return issue;
	if (partialCancellation) return "partiallyCancelled";
	if (!states[0]) {
		if (partial && whole === "delivered") return "partiallyDelivered";
		return partial && whole === "shipped" ? "partiallyShipped" : whole;
	}
	const delivered = states.filter((s) => s === "delivered").length;
	if (delivered)
		return delivered === states.length && !partial ? "delivered" : "partiallyDelivered";
	if (
		states.every((s) => s === states[0]) &&
		(terminal.includes(states[0]) || states[0] === "cancelled")
	)
		return states[0];
	if (states.includes("cancelled")) return "partiallyCancelled";
	if (states.includes("readyForPickup")) return "readyForPickup";
	if (states.includes("outForDelivery")) return "outForDelivery";
	if (partial) return "partiallyShipped";
	if (states.includes("inTransit")) return "inTransit";
	if (states.includes("shipped")) return "shipped";
	return whole;
}

// The caller supplies oldest first, including surviving archived and trashed evidence.
export function projectOrder(id: string, version: number, observations: Observation[]) {
	const packages = new Map<string, Package>();
	const keys = new Set(observations.flatMap((o) => o.evidence.shipments.map(trackingKey)));
	const numbered = observations.some((o) => o.evidence.orderNumber);
	const single = keys.size === 1;
	let whole: OrderStatus = "unknown";
	let merchant: string | undefined;
	let orderNumber: string | undefined;
	let orderUrl: string | undefined;
	let itemCount: number | undefined;
	let itemSummary: string | undefined;
	let total: string | undefined;
	let eta: string | undefined;
	let possibleOrders: string[] | undefined;
	let partial = false;
	let partialCancellation = false;
	const messages = [];
	for (const { evidence: e, ...message } of observations) {
		merchant ??= e.merchant;
		orderNumber ??= e.orderNumber;
		if (!numbered || e.orderNumber) orderUrl = e.orderUrl ?? orderUrl;
		possibleOrders ??= e.possibleOrders;
		if (!e.partial && (!e.shipments.length || e.status === "confirmed" || !numbered)) {
			itemCount ??= e.itemCount;
			itemSummary ??= e.itemSummary;
			total ??= e.total;
		}
		const changesPart = e.partial && (terminal.includes(e.status) || e.status === "cancelled");
		if (e.partial && e.status === "cancelled") partialCancellation = true;
		else if (["shipped", "inTransit", "outForDelivery", "delivered"].includes(e.status))
			partialCancellation = false;
		if (!changesPart && e.partial) partial = true;

		if (!changesPart && (!e.shipments.length || e.status === "confirmed")) {
			whole = advance(whole, e.status);
			// A merchant may omit tracking from a later delivery or exception.
			// Do not guess which package changed in a split order.
			if (single && !e.partial && !e.shipments.length) {
				for (const p of packages.values()) {
					p.status = advance(p.status, e.status);
					if (e.eta) recordEstimate(p, e.eta);
				}
			}
			if (!e.partial && e.status === "delivered") partial = false;
			eta = e.eta ?? eta;
		}
		for (const s of e.shipments) {
			const key = trackingKey(s);
			let p = packages.get(key);
			if (!p) {
				p = {
					carrier: s.carrier,
					tracking: s.tracking,
					status: single && !partial ? whole : "unknown",
					estimates: [],
				};
				const url = trackingUrl(s.carrier, s.tracking);
				if (url) p.trackingUrl = url;
				if (single && eta) recordEstimate(p, eta);
				packages.set(key, p);
			}
			if (!changesPart) {
				p.status = advance(p.status, s.status ?? e.status);
				if (
					issues.includes(whole) &&
					["inTransit", "outForDelivery", "delivered", "readyForPickup"].includes(p.status)
				)
					whole = "unknown";
			}
			const expected = s.eta ?? e.eta;
			if (expected) recordEstimate(p, expected);
			if (s.itemSummary) p.itemSummary = s.itemSummary;
			if (s.itemCount) p.itemCount = s.itemCount;
		}
		messages.push({
			...message,
			status: e.status,
			eta: e.eta,
			tracking: e.shipments.map((s) => s.tracking),
		});
	}
	messages.reverse();
	const shipments = [...packages.values()];
	const knownItems = shipments.reduce((n, s) => n + (s.itemCount ?? 0), 0);
	if (itemCount && knownItems === itemCount) partial = false;
	if (
		itemCount &&
		knownItems > 0 &&
		knownItems < itemCount &&
		shipments.every((s) => s.itemCount) &&
		whole !== "delivered"
	)
		partial = true;
	const status = combinedStatus(whole, shipments, partial, partialCancellation);
	const remaining = shipments.filter(
		(s) => !["delivered", "cancelled", "returned", "refunded"].includes(s.status),
	);
	if (shipments.length) {
		const next = remaining.length === 1 ? remaining[0] : undefined;
		eta = next && next.estimates.length <= 1 ? next.eta : undefined;
	}
	if (
		["delivered", "cancelled", "returned", "refunded", "deliveryFailed", "delayed"].includes(status)
	)
		eta = undefined;
	return {
		id,
		version,
		merchant,
		orderNumber,
		orderUrl,
		status,
		itemCount,
		itemSummary,
		total,
		eta,
		shipments,
		messages,
		shipmentOnly: !orderNumber,
		partial,
		possibleOrders,
	};
}

export type OrderCache = Map<string, ReturnType<typeof projectOrder> | null>;
export function orderProperty(store: Store, emailId: string, cache?: OrderCache) {
	if (store.policy.shared) return;
	const group = store.one<{ group_id: string | null }>(
		"SELECT group_id FROM order_evidence WHERE email_id=?",
		emailId,
	)?.group_id;
	if (!group) return;
	if (cache?.has(group)) return cache.get(group) ?? undefined;
	const rows = store.all<{
		email_id: string;
		thread_id: string;
		received_at: number;
		subject: string | null;
		sender: string | null;
		evidence: string;
		version: number;
	}>(
		`SELECT o.email_id,e.thread_id,e.received_at,substr(e.subject,1,240) AS subject,substr(e.from_addr,1,160) AS sender,o.evidence,o.version
		FROM order_evidence o JOIN email e ON e.id=o.email_id WHERE o.group_id=?
		ORDER BY e.received_at,e.rowid LIMIT ?`,
		group,
		MAX_MESSAGES + 1,
	);
	if (!rows[0] || rows.length > MAX_MESSAGES) {
		cache?.set(group, null);
		return;
	}
	const order = projectOrder(
		group,
		rows[0].version,
		rows.map((r) => ({
			emailId: r.email_id,
			threadId: r.thread_id,
			subject: r.subject ?? "",
			sender: r.sender ?? "",
			receivedAt: new Date(r.received_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
			evidence: JSON.parse(r.evidence),
		})),
	);
	cache?.set(group, order);
	return order;
}

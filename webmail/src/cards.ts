// SPDX-License-Identifier: AGPL-3.0-only
import type { Email, Order } from "./types.js";

type ReaderCard =
	| { kind: "order"; order: OrderCard }
	| { kind: "authentication"; title: string; code: string | undefined; link: URL | undefined }
	| { kind: "calendar" | "purchase"; title: string; details: string[] };

const purposes = new Map([
	["signIn", "Sign in"],
	["verify", "Verify account"],
	["reset", "Reset password"],
]);
const calendarTitles = new Map([
	["CANCEL", "Calendar cancellation"],
	["REPLY", "Invitation response"],
	["REQUEST", "Calendar invitation"],
]);

function actionUrl(value?: string): URL | undefined {
	if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[^/?#]/i.test(value)) return;
	if (/[\\\s]/.test(value)) return;
	try {
		const url = new URL(value);
		if (url.protocol === "https:" && url.host && !url.username && !url.password) return url;
	} catch {
		// A malformed fact must not prevent the rest of the message from rendering.
	}
}

const carriers = new Map([
	["UPS", "www.ups.com"],
	["USPS", "tools.usps.com"],
	["FedEx", "www.fedex.com"],
	["DHL", "www.dhl.com"],
]);

const stages = new Map([
	["confirmed", "Confirmed"],
	["processing", "Processing"],
	["shipped", "Shipped"],
	["partiallyShipped", "Partially shipped"],
	["partiallyDelivered", "Partially delivered"],
	["partiallyCancelled", "Partially cancelled"],
	["readyForPickup", "Ready for pickup"],
	["actionRequired", "Action required"],
	["inTransit", "In transit"],
	["outForDelivery", "Out for delivery"],
	["delivered", "Delivered"],
	["delayed", "Delayed"],
	["deliveryFailed", "Delivery failed"],
	["cancelled", "Cancelled"],
	["returnRequested", "Return requested"],
	["returned", "Returned"],
	["refunded", "Refunded"],
]);

function label(value?: string) {
	return typeof value === "string" ? value.trim() : "";
}

function stage(status: string) {
	return {
		text: stages.get(status) ?? "",
		alert: status === "actionRequired" || status === "delayed" || status === "deliveryFailed",
	};
}

export type OrderCard = NonNullable<ReturnType<typeof orderCard>>;

function orderCard(order?: Order | null) {
	if (
		!order ||
		!label(order.id) ||
		!Array.isArray(order.shipments) ||
		!Array.isArray(order.messages)
	)
		return;
	const shipments = order.shipments
		.filter((s) => label(s?.tracking))
		.map((s) => {
			const link = actionUrl(s.trackingUrl);
			return {
				carrier: label(s.carrier),
				tracking: label(s.tracking),
				status: stage(s.status),
				eta: label(s.eta),
				link: link && link.host === carriers.get(s.carrier) ? link : undefined,
			};
		});
	const messages = order.messages
		.filter(
			(m) => label(m?.emailId) && label(m.threadId) && Number.isFinite(Date.parse(m.receivedAt)),
		)
		.map((m) => ({
			emailId: m.emailId,
			threadId: m.threadId,
			subject: label(m.subject) || "(No subject)",
			receivedAt: m.receivedAt,
			status: stage(m.status),
		}));
	const count = order.itemCount;
	const number = label(order.orderNumber);
	const merchant = label(order.merchant);
	const items =
		count && Number.isSafeInteger(count) && count > 0
			? `${count} item${count === 1 ? "" : "s"}`
			: "";
	if (!merchant && !number && !shipments.length && !messages.length) return;
	return {
		title: merchant || (number ? "Order" : "Shipment"),
		summary: [number && `Order #${number}`, items, label(order.total)].filter(Boolean).join(" · "),
		status: stage(order.status),
		eta: label(order.eta),
		link: actionUrl(order.orderUrl),
		shipments,
		messages,
		truncated: order.truncated === true,
	};
}

// Resolve only server-approved actions. Missing cards denote an older server, while
// an empty list explicitly withholds every action, even if a fact is still present.
export function readerCards({
	triage,
	calendarEvent,
}: Pick<Email, "triage" | "calendarEvent">): ReaderCard[] {
	if (!triage) return [];
	const facts = Array.isArray(triage.keyFacts)
		? triage.keyFacts.filter(
				(f) =>
					f &&
					(f.confidence === undefined || f.confidence === "sure") &&
					typeof f.value === "string" &&
					f.value.trim(),
			)
		: [];
	const codes = facts.filter((f) => f.kind === "code");
	const code = codes.length === 1 ? codes[0]?.value : undefined;
	const { cards } = triage;
	if (cards === undefined)
		return code ? [{ kind: "authentication", title: "Sign-in code", code, link: undefined }] : [];
	if (!Array.isArray(cards)) return [];

	const result: ReaderCard[] = [];
	if (cards.some((c) => c?.kind === "calendar")) {
		const title = calendarTitles.get(calendarEvent?.method ?? "") ?? "Calendar";
		const status =
			calendarEvent?.applied === true
				? "Applied"
				: calendarEvent?.applied === false
					? "Not applied"
					: "No update recorded";
		const details = [status];
		if (typeof calendarEvent?.detail === "string" && calendarEvent.detail)
			details.push(calendarEvent.detail);
		result.push({ kind: "calendar", title, details });
	} else {
		const auth = cards.filter((c) => c?.kind === "authentication");
		const card = auth.length === 1 ? auth[0] : undefined;
		const title = purposes.get(card?.purpose ?? "");
		if (title && Array.isArray(card?.actions)) {
			const copy = card.actions.includes("copyCode") ? code : undefined;
			const links = facts.filter(
				(f) => f.kind === "loginLink" && (f.linkKind ?? "signIn") === card.purpose,
			);
			const link =
				card.actions.includes("openLink") && links.length === 1 && links[0]
					? actionUrl(links[0].value)
					: undefined;
			if (copy || link) result.push({ kind: "authentication", title, code: copy, link });
		}
	}
	const purchase = cards.find((c) => c?.kind === "purchase");
	const order = purchase && orderCard(triage.order);
	const fields = purchase?.fields;
	if (order) result.push({ kind: "order", order });
	else if (Array.isArray(fields)) {
		const details: string[] = [];
		for (const [kind, label] of Object.entries({
			order: "Order",
			total: "Total",
			tracking: "Tracking",
		})) {
			if (fields.includes(kind))
				for (const fact of facts) if (fact.kind === kind) details.push(`${label} ${fact.value}`);
		}
		if (details.length) result.push({ kind: "purchase", title: "Purchase", details });
	}
	return result;
}

// SPDX-License-Identifier: AGPL-3.0-only
import type { ParsedEmail } from "../mailcore";
import { cleanLink, hasHtmlBody, type LoginAnchor, visibleLoginText } from "../push/links";
import { domainOf } from "../push/policy";
import { stripQuotedAndFooter } from "./login";
import { isCalendarInvite, noticeKind } from "./notices";

export type OrderStatus =
	| "confirmed"
	| "processing"
	| "shipped"
	| "inTransit"
	| "outForDelivery"
	| "delivered"
	| "delayed"
	| "deliveryFailed"
	| "readyForPickup"
	| "actionRequired"
	| "cancelled"
	| "returnRequested"
	| "returned"
	| "refunded"
	| "unknown";

interface Shipment {
	carrier: string;
	tracking: string;
	status?: OrderStatus;
	eta?: string;
	itemSummary?: string;
	itemCount?: number;
}

export interface OrderEvidence {
	merchantKey?: string;
	merchant?: string;
	orderNumber?: string;
	/** Multiple references describe the parcel, never a bridge between orders. */
	possibleOrders?: string[];
	shipmentOnly?: boolean;
	partial?: boolean;
	status: OrderStatus;
	itemCount?: number;
	itemSummary?: string;
	total?: string;
	eta?: string;
	orderUrl?: string;
	shipments: Shipment[];
}

// Authenticated shared senders don't establish a merchant identity. Do not use
// display names, Reply-To, logos or a guessed last-two-label domain for joins.
const SHARED =
	/(?:^|\.)(?:gmail\.com|googlemail\.com|yahoo\.com|outlook\.com|live\.com|hotmail\.com|aol\.com|icloud\.com|me\.com|proton(?:mail)?\.(?:me|com)|shopifyemail\.com|shopify\.com|sendgrid\.net|amazonses\.com|mailchimp\.com|paypal\.com|stripe\.com|squareup\.com|docusign\.(?:net|com))$/;
const CARRIERS = [
	["ups.com", "UPS"],
	["usps.com", "USPS"],
	["usps.gov", "USPS"],
	["fedex.com", "FedEx"],
	["dhl.com", "DHL"],
] as const;

function carrierDomain(domain: string): string | undefined {
	return CARRIERS.find(([host]) => domain === host || domain.endsWith(`.${host}`))?.[1];
}

const AMAZON = /(?:^|\.)(amazon\.(?:com|co\.uk|ca|de|fr|it|es|co\.jp|com\.au))$/;
function merchantDomain(domain: string): string {
	// Fold transactional senders only where the domain beneath them is
	// itself specific to one store. Keep unrelated tenants separate.
	const known =
		/(?:^|\.)(walmart\.com|target\.com|bestbuy\.com|apple\.com|suitsupply\.com|sunlu\.com)$/.exec(
			domain,
		);
	return AMAZON.exec(domain)?.[1] ?? known?.[1] ?? domain;
}

const NOT_ORDER =
	/^(?:re|fw|fwd)\s*:|\b(?:delivery status notification|undelivered mail|invoice|statement|subscription|renewal|reservation|booking|appointment|newsletter|survey|review (?:your|the) (?:order|purchase)|rate your|feedback|promo code|coupon|your next order|order now|reorder|buy again|your cart|confirm your email|account verification|verification code|security code|sign[- ]?in|log[- ]?in|one[- ]?time|reset (?:your )?password)\b/i;
const ORDER =
	/\border\b(?:[ \t]+(?:confirmation|reference|summary))?(?:\s{0,4}(?:id|no\.?|number)\b\.?)?\s{0,4}[:#]?\s{0,4}#?\s{0,4}(?=[a-z0-9-]{0,39}\d)([a-z0-9][a-z0-9-]{2,38}[a-z0-9])(?![\w/-]|\.[a-z0-9])/gi;
const AMAZON_NUMBER = /(?<!\d)\d{3}-\d{7}-\d{7}(?!\d)/g;

function validNumber(value: string): boolean {
	return !/^20\d\d(?:-\d\d-\d\d)?$/.test(value);
}

// Prefer the subject over boilerplate about previous steps in the body.
// Don't treat future "will be delivered" as a delivery.
const STATES: [OrderStatus, RegExp][] = [
	[
		"refunded",
		/\b(?:refunded|refund (?:has been |was )?(?:issued|processed|sent)|issued (?:you )?a refund)\b/i,
	],
	[
		"returned",
		/\b(?:returned to sender|return (?:has been |was )?(?:received|completed|processed)|received your return)\b/i,
	],
	[
		"returnRequested",
		/\b(?:return (?:request(?:ed)?|started|initiated|approved|label)|requested a return)\b/i,
	],
	["cancelled", /\b(?:cancelled|canceled|order cancellation|cancellation confirmation)\b/i],
	[
		"deliveryFailed",
		/\b(?:delivery (?:has )?failed|delivery (?:attempt(?:ed)?|exception|unsuccessful)|attempted delivery|could(?: not|n['’]t) deliver|unable to deliver|not delivered|undeliverable)\b/i,
	],
	[
		"actionRequired",
		/\b(?:action (?:needed|required)|payment (?:failed|declined|revision needed)|problem with your (?:order|delivery))\b/i,
	],
	[
		"delayed",
		/\b(?:delayed|running late|arriving late|rescheduled|delivery delay|shipping delay)\b/i,
	],
	["readyForPickup", /\b(?:ready|available) for (?:in-store |store )?pick[ -]?up\b/i],
	["outForDelivery", /\bout[- ]for[- ]delivery\b/i],
	[
		"delivered",
		/(?:^|\b(?:was|been|just|successfully|partially|package|order|parcel|shipment|items?|status:|now)\s+|\n)\s*delivered\b/i,
	],
	["inTransit", /\bin[- ]transit\b/i],
	[
		"shipped",
		/(?:^|\b(?:has|have|was|been|just|we|partially|package|order|parcel|shipment|items?|status:|now)\s+|\n)\s*(?:shipped|dispatched)\b|\b(?:shipment confirmation|shipping confirmation|on (?:its|the) way|shipped your (?:order|package))\b/i,
	],
	[
		"processing",
		/\b(?:processing (?:your|order)|(?:is |now |being )processing|being processed|preparing (?:your order|for shipment))\b/i,
	],
	[
		"confirmed",
		/\b(?:order confirmation|order (?:has been |is |was )?(?:confirmed|placed|received)|(?:confirmed|received) your order|thank(?:s| you) for your (?:order|purchase))\b/i,
	],
];

function state(text: string): OrderStatus {
	const normalized = text.replace(ORDER, (m, value: string) =>
		validNumber(value) && !/confirmation/i.test(m) ? "order" : m,
	);
	return STATES.find(([, pattern]) => pattern.test(normalized))?.[0] ?? "unknown";
}

// Preserve the sender's date or window. Don't turn an arbitrary number
// after "delivery" (e.g. a fee, package count or tracking ID) into an ETA.
const WHEN =
	/\b(?:(?:new |estimated |expected |scheduled )?(?:arrival|delivery)(?: date| estimate| expected| window)?|expected to arrive|scheduled for delivery|will (?:arrive|be delivered)|arriv(?:es|ing)|eta)\s{0,4}:?\s{0,4}(?:(?:on|by|for|is) )?/;
const DAY =
	/(?:today|tomorrow|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)/;
const DATE =
	/(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?|\d{4}-\d\d-\d\d|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/;
const WINDOW =
	/(?:,? (?:by |between |from |at )?\d{1,2}(?::\d\d)?(?: ?[ap]m)?(?: ?(?:[-–—]|to|and) ?\d{1,2}(?::\d\d)?)? ?[ap]m)/;
const ETA = new RegExp(
	`${WHEN.source}((?:${DAY.source}(?:,? ${DATE.source})?|${DATE.source})${WINDOW.source}?)\\b`,
	"i",
);

// Numeric ranges overlap. Never guess a courier from a bare 12-digit ID.
function trackingCarrier(value: string, hint?: string): string | undefined {
	if (/^1Z[A-Z0-9]{16}$/.test(value)) return "UPS";
	if (/^TBA\d{10,15}$/.test(value)) return "Amazon";
	if (hint === "FedEx" && /^(?:\d{12}|\d{15}|\d{20}|\d{22})$/.test(value)) return hint;
	if (hint === "DHL" && /^\d{10}$/.test(value)) return hint;
	if (/^(?:9\d{19}(?:\d{2})?|[A-Z]{2}\d{9}US)$/.test(value)) return "USPS";
	return undefined;
}

// Construct a destination only for a recognized carrier and number. No URLs,
// credentials, userinfo or redirects from the original message are replayed.
export function trackingUrl(carrier: string, tracking: string): string | undefined {
	if (trackingCarrier(tracking, carrier) !== carrier) return;
	switch (carrier) {
		case "UPS":
			return `https://www.ups.com/track?tracknum=${tracking}`;
		case "USPS":
			return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${tracking}`;
		case "FedEx":
			return `https://www.fedex.com/fedextrack/?trknbr=${tracking}`;
		case "DHL":
			return `https://www.dhl.com/global-en/home/tracking.html?tracking-id=${tracking}`;
	}
}

const TRACKING =
	/\b(?:(ups|usps|fedex|dhl|amazon)(?: (?:ground|express|priority mail|home delivery))?\s{0,4})?(?:tracking(?:\s{0,4}(?:number|no\.?|id|code))?|waybill)\s{0,4}[:#]?\s{0,4}#?\s{0,4}([a-z0-9]{10,22})(?![\w-])/gi;

function references(
	text: string,
	links: readonly LoginAnchor[],
	merchant: string,
	carrier?: string,
) {
	const amazon = AMAZON.test(merchant);
	const orders = new Set<string>();
	const parcels = new Map<string, Shipment>();
	const add = (id: string, hint?: string) => {
		const tracking = id.toUpperCase();
		const matched = trackingCarrier(tracking, hint);
		if (
			!matched ||
			(carrier && carrier !== matched) ||
			(hint && hint !== matched) ||
			(matched === "Amazon" && !amazon)
		)
			return;
		parcels.set(tracking, { carrier: matched, tracking });
	};
	if (amazon) {
		for (const match of text.matchAll(AMAZON_NUMBER)) orders.add(match[0]);
	} else {
		for (const match of text.matchAll(ORDER)) {
			const value = match[1]?.toUpperCase();
			if (value && validNumber(value)) orders.add(value);
		}
	}
	for (const match of text.matchAll(TRACKING)) {
		const hint = CARRIERS.find(([, name]) => name.toLowerCase() === match[1]?.toLowerCase())?.[1];
		if (match[2]) add(match[2], carrier ?? hint);
	}
	// These formats are self-identifying even on a line with no label.
	for (const match of text.matchAll(/\b(?:1Z[A-Z\d]{16}|TBA\d{10,15})\b/gi)) add(match[0]);
	// Inspect only visible/surface links. Never dereference a URL or recurse
	// through a redirect. A second Amazon ID is a veto on a single-order join.
	for (const { href } of links) {
		const safe = cleanLink(href);
		if (!safe) continue;
		const url = new URL(safe);
		const host = carrierDomain(url.hostname);
		if (
			amazon &&
			merchantDomain(url.hostname) === merchant &&
			/order|progress-tracker|shipment|summary/i.test(safe)
		) {
			for (const match of safe.matchAll(AMAZON_NUMBER)) orders.add(match[0]);
		}
		if (!host) continue;
		url.searchParams.forEach((value, key) => {
			if (/^(?:tracknum|tracknums|tlabels|trknbr|tracking-?id|trackingnumber)$/i.test(key))
				add(value, host);
		});
	}
	return { orders: [...orders], shipments: [...parcels.values()] };
}

// Attach a package-specific update only if its row identifies one parcel.
// Never spread e.g. "delivered" from the first row across its siblings.
function parcelRows(text: string, shipments: Shipment[]): boolean {
	let found = false;
	for (const line of text.split("\n")) {
		const upper = line.toUpperCase();
		const matches = shipments.filter((s) => upper.includes(s.tracking));
		const parcel = matches[0];
		if (matches.length !== 1 || !parcel) continue;
		const detail = line
			.slice(upper.indexOf(parcel.tracking) + parcel.tracking.length)
			.replace(/^[\s|:–—-]+/, "");
		const status = state(detail);
		if (status !== "unknown") {
			parcel.status = status;
			found = true;
		}
		const eta = ETA.exec(detail)?.[1];
		if (eta && status !== "delivered") parcel.eta = eta;
	}
	if (found) {
		for (const parcel of shipments) parcel.status ??= "unknown";
	}
	return found;
}

const PARTIAL =
	/\b(?:partial(?:ly)?|(?:part|some|one|a portion) of (?:the |your )?(?:order|items|shipment)|(?:one|\d+) of \d+ (?:items?|spools?|products?)|(?:shipment|package) \d+ of \d+|split shipment|shipped separately)\b/i;
const PARTIAL_CHANGE =
	/\b(?:(?:cancelled|canceled|refunded|returned) (?:one|an?|\d+|some|one or more) items?|(?:one|an?|\d+|some|one or more) items? (?:in |from )?(?:(?:your|this) order )?(?:(?:has|have) been |(?:was|were) )?(?:cancelled|canceled|refunded|returned))\b/i;
const TOTAL =
	/(?:^|\n|\b(?:order|grand) )total\s{0,4}:?\s{0,4}((?:[$€£]|(?:usd|gbp|eur|cad|aud)\s)\d{1,7}(?:,\d{3})*(?:\.\d{2})?)(?![\d.,])/gi;
const ITEMS =
	/(?:^|\n)(?:items?(?: in this (?:order|shipment|package))?|products?)\s*:\s*([^\n]{2,96})(?:$|\n)/i;

function details(evidence: OrderEvidence, text: string, amazon: boolean) {
	const shipment = evidence.shipments.length === 1 ? evidence.shipments[0] : undefined;
	const units = /\b(\d{1,3}) (?:items?|products?|spools?)\b/i.exec(text);
	const split = /\b(\d{1,3}) of (\d{1,3}) (?:items?|products?|spools?)\b/i.exec(text);
	const count = Number(split?.[1] ?? units?.[1]);
	const summary = amazon
		? undefined
		: (ITEMS.exec(text)?.[1]?.trim() ??
			(!split && units && /spools?/i.test(units[0]) ? units[0] : undefined));
	if (count) {
		if (!evidence.partial || evidence.shipmentOnly) evidence.itemCount = count;
		if (shipment) shipment.itemCount = count;
	}
	if (
		summary &&
		!/[\p{C}<>@]|\b(?:https?|order|tracking|payment|address|password|code)\b|^\d+$/iu.test(summary)
	) {
		if (!evidence.partial) evidence.itemSummary = summary;
		if (shipment) shipment.itemSummary = summary;
	}
	// Even an unqualified "Total" can mean one parcel or a credit. Restrict
	// this field to purchase confirmations and ignore conflicting amounts.
	if (evidence.status === "confirmed" && !evidence.partial && !evidence.shipmentOnly) {
		const values = new Set(Array.from(text.matchAll(TOTAL), (match) => match[1]));
		const [total] = values;
		if (values.size === 1 && total) evidence.total = total;
	}
}

export function extractOrder(
	parsed: ParsedEmail,
	authFrom: string | null,
	links: readonly LoginAnchor[] = [],
): OrderEvidence | null {
	const sender = parsed.from?.[0];
	const subject = parsed.subject?.trim().replace(/\s+/g, " ") ?? "";
	if (
		!authFrom ||
		!sender ||
		sender.email.toLowerCase() !== authFrom.toLowerCase() ||
		parsed.fromCount !== 1 ||
		(parsed.fromAddresses ?? parsed.from?.length) !== 1 ||
		!subject ||
		subject.length > 512 ||
		NOT_ORDER.test(subject) ||
		isCalendarInvite(parsed) ||
		noticeKind(parsed) ||
		parsed.parts?.some((p) => /^(?:message\/delivery-status|multipart\/report)$/i.test(p.type))
	)
		return null;
	const domain = domainOf(authFrom);
	if (!domain.includes(".") || SHARED.test(domain)) return null;
	const carrier = carrierDomain(domain);
	const key = merchantDomain(domain);
	const amazon = AMAZON.test(key);
	if (hasHtmlBody(parsed) && !links[0]?.visibleText) return null;
	const body = stripQuotedAndFooter(visibleLoginText(parsed, links));
	if (
		/\b(?:(?:verification|security|log[- ]?in|one[- ]?time|sign[- ]?in) (?:passcode|code|link|password)|magic link|password reset|invoice (?:id|number)|subscription renewal|booking confirmation|reservation confirmation)\b/i.test(
			body.slice(0, 512),
		)
	)
		return null;
	let status = state(subject);
	if (status === "unknown" && amazon && /^ordered[:!]/i.test(subject)) status = "confirmed";
	if (status === "unknown") {
		// A bare reference in a signature, conversation or advertisement
		// isn't sufficient to suppress the message from the ordinary list.
		if (
			!/\b(?:order|shipments?|packages?|parcels?|tracking|delivery|return|refund)\b/i.test(subject)
		)
			return null;
		for (const line of body.slice(0, 1024).split("\n", 12)) {
			status = state(line);
			if (status !== "unknown") break;
		}
	}
	const visible = [...links];
	// In plain text, apply the same host checks as for a visible HTML link.
	// A query parameter is not an order number or a tracking label.
	const text = `${subject}\n${body}`.replace(/https?:\/\/[^\s<>"']+/gi, (href) => {
		visible.push({ href, text: "" });
		return " ";
	});
	if (visible.length > 128) return null;
	const { orders, shipments } = references(text, visible, key, carrier);
	if (orders.length > 8 || shipments.length > 12) return null;
	const eta = ETA.exec(text)?.[1]?.trim();
	const hasParcelRows = shipments.length > 1 && parcelRows(text, shipments);
	if (status === "unknown" && !hasParcelRows && !(shipments.length && eta)) return null;
	const shipping = [
		"shipped",
		"inTransit",
		"outForDelivery",
		"delivered",
		"delayed",
		"deliveryFailed",
		"readyForPickup",
		"unknown",
	].includes(status);
	const evidence: OrderEvidence = { status, shipments };
	if (
		eta &&
		shipments.length <= 1 &&
		(shipping || status === "confirmed" || status === "processing") &&
		status !== "delivered"
	)
		evidence.eta = eta;
	if (shipments.length === 1 && shipments[0] && shipping) {
		shipments[0].status = status;
		if (evidence.eta) shipments[0].eta = evidence.eta;
	}
	// Carrier notices can only annotate an exact, unique tracking match.
	// A reference alone (including an order number) never identifies a shop.
	if (carrier) return shipments.length === 1 && shipping ? evidence : null;
	if (orders.length > 1 && !(amazon && shipping)) return null;
	if (orders.length === 0 && !(shipments.length === 1 && shipping)) return null;
	if (orders.length === 1 && orders[0]) evidence.orderNumber = orders[0];
	else {
		evidence.shipmentOnly = true;
		if (orders.length > 1) evidence.possibleOrders = orders;
	}
	evidence.merchantKey = key;
	const name = sender.name?.trim().replace(/\s+/g, " ");
	evidence.merchant = amazon
		? "Amazon"
		: name && name.length <= 64 && !/[\p{C}<>@]/u.test(name)
			? name
			: key;
	if (amazon) {
		evidence.orderUrl =
			"https://www." +
			key +
			"/gp/your-account/" +
			(evidence.orderNumber ? `order-details?orderID=${evidence.orderNumber}` : "order-history");
	}
	if (PARTIAL.test(text) || PARTIAL_CHANGE.test(text)) evidence.partial = true;
	details(evidence, text, amazon);
	return evidence;
}

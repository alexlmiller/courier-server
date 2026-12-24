// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { parseEmail } from "../src/mailcore";
import { loginAnchors } from "../src/push/links";
import { extractOrder, trackingUrl } from "../src/triage/order-extract";

const SHOP = "orders@store.test";
const UPS = "1Z0000000000000001";
const USPS = "9400000000000000000000";
const FEDEX = "200000000001";
const FIRST = "000-0000000-0000001";
const SECOND = "000-0000000-0000002";

function message(subject: string, body: string, from = SHOP, html = false) {
	const raw = new TextEncoder().encode(
		[
			`From: Test Shop <${from}>`,
			`Subject: ${subject}`,
			`Content-Type: text/${html ? "html" : "plain"}; charset=utf-8`,
			"",
			body,
			"",
		].join("\r\n"),
	);
	const parsed = parseEmail(raw);
	return { parsed, links: loginAnchors(raw, parsed) };
}

function evidence(subject: string, body = "", from = SHOP, html = false) {
	const { parsed, links } = message(subject, body, from, html);
	return extractOrder(parsed, from, links);
}

describe("purchase events", () => {
	it("requires an authenticated single From address and a merchant-specific domain", () => {
		const { parsed } = message("Order #AB123 confirmed", "");
		expect(extractOrder(parsed, null)).toBeNull();
		expect(extractOrder(parsed, "other@store.test")).toBeNull();
		expect(extractOrder({ ...parsed, fromCount: 2 }, SHOP)).toBeNull();
		expect(extractOrder({ ...parsed, fromAddresses: 2 }, SHOP)).toBeNull();
		expect(evidence("Order #AB123 confirmed", "", "orders@gmail.com")).toBeNull();
		expect(evidence("Order #AB123 confirmed", "", "orders@shopifyemail.com")).toBeNull();
		expect(evidence("Order #AB123 confirmed", "", "orders@store.other.test")?.merchantKey).toBe(
			"store.other.test",
		);
	});

	it("keeps the actual order number, item summary, count and total, even with boilerplate", () => {
		expect(
			evidence(
				"Order #ab-123 confirmed",
				"4 items\nItems: Cotton towels\nSubtotal $60.00\nOrder total: $64.50\nYour order will be delivered in a week\n--\nOrder ID: Z9000",
			),
		).toEqual({
			merchantKey: "store.test",
			merchant: "Test Shop",
			orderNumber: "AB-123",
			itemCount: 4,
			itemSummary: "Cotton towels",
			total: "$64.50",
			status: "confirmed",
			shipments: [],
		});
	});

	it("never promotes a shipment subtotal or a credit to the purchase total", () => {
		expect(
			evidence("Order confirmation #B1234", "Subtotal: $30.00\nShipment total: $32.00")?.total,
		).toBeUndefined();
		expect(
			evidence("Order confirmation #B1234", "Total: $32.00\nOrder total: $51.00")?.total,
		).toBeUndefined();
		expect(
			evidence("Order confirmation #B1234", "Shipment subtotal: $32.00\nOrder total: $51.00")
				?.total,
		).toBe("$51.00");
		expect(evidence("Order #B1234 shipped", "Total: $32.00")?.total).toBeUndefined();
		expect(evidence("Refund issued", "Order #B1234\nTotal: $32.00")?.total).toBeUndefined();
	});

	it("reads the event before the policy text and doesn't infer a delivery from a future date", () => {
		expect(
			evidence(
				"Your order #AB123",
				"Thank you for your order.\nExpected delivery: Thursday, April 18\nAny refund issued may take 5 days.",
			),
		).toMatchObject({ orderNumber: "AB123", status: "confirmed", eta: "Thursday, April 18" });
	});

	it.each([
		["Order confirmation", "confirmed"],
		["Your order is being processed", "processing"],
		["Your order has shipped", "shipped"],
		["Your shipment is in transit", "inTransit"],
		["Your package is out for delivery", "outForDelivery"],
		["Order #A1234 delivered", "delivered"],
		["Your package was not delivered", "deliveryFailed"],
		["Delivery attempted", "deliveryFailed"],
		["Delivery delayed", "delayed"],
		["Action required on your order", "actionRequired"],
		["Your order is ready for pickup", "readyForPickup"],
		["Your order was canceled", "cancelled"],
		["Return requested", "returnRequested"],
		["We received your return", "returned"],
		["Refund processed", "refunded"],
	])("recognizes %s", (subject, status) => {
		expect(evidence(subject, "Order ID: A1234\nYour order will be delivered soon.")?.status).toBe(
			status,
		);
	});

	it("separates package-specific quantities from the order", () => {
		const result = evidence(
			"Part of your order #B2345 shipped",
			`2 items\nItems in this shipment: 2 bath towels\nUSPS tracking number: ${USPS}\nEstimated delivery: Tuesday, March 12`,
		);
		expect(result).toMatchObject({
			orderNumber: "B2345",
			partial: true,
			status: "shipped",
			eta: "Tuesday, March 12",
			shipments: [
				{
					carrier: "USPS",
					tracking: USPS,
					status: "shipped",
					itemCount: 2,
					itemSummary: "2 bath towels",
					eta: "Tuesday, March 12",
				},
			],
		});
		expect(result?.itemCount).toBeUndefined();
		expect(result?.itemSummary).toBeUndefined();
		expect(
			evidence("1 item in your order was canceled", "Order #B2345\n1 of 11 items"),
		).toMatchObject({ partial: true, orderNumber: "B2345", status: "cancelled" });
	});

	it("deduplicates parcel numbers and never allocates whole-order details to multiple packages", () => {
		expect(
			evidence(
				"Your order #A123 shipped",
				`4 items\nUPS tracking: ${UPS}\nFedEx tracking number: ${FEDEX}\nTracking #${UPS}`,
			)?.shipments,
		).toEqual([
			{ carrier: "UPS", tracking: UPS },
			{ carrier: "FedEx", tracking: FEDEX },
		]);
	});

	it("counts a split package once without treating the order count as its contents", () => {
		const e = evidence(
			"2 of 4 items shipped",
			`Order #A123\nFedEx Ground tracking number: ${FEDEX}`,
		);
		expect(e).toMatchObject({
			partial: true,
			status: "shipped",
			shipments: [{ carrier: "FedEx", tracking: FEDEX, itemCount: 2 }],
		});
		expect(e?.itemCount).toBeUndefined();
		expect(evidence("We canceled 1 item from your order", "Order #A123")).toMatchObject({
			status: "cancelled",
			partial: true,
		});
		expect(evidence("Order #A1234 confirmed", "4 spools")).toMatchObject({
			itemCount: 4,
			itemSummary: "4 spools",
		});
	});

	it("keeps status and arrival windows on the matching parcel row only", () => {
		const result = evidence(
			"Shipment update for order #A123",
			`UPS tracking: ${UPS} - Delivered\nFedEx tracking: ${FEDEX} - In transit. Expected delivery: Friday by 6 PM`,
		);
		expect(result?.eta).toBeUndefined();
		expect(result?.shipments).toEqual([
			{ carrier: "UPS", tracking: UPS, status: "delivered" },
			{ carrier: "FedEx", tracking: FEDEX, status: "inTransit", eta: "Friday by 6 PM" },
		]);
		expect(evidence("Order #A123 shipped", "Delivery: 2-3 business days")?.eta).toBeUndefined();
	});

	it("keeps an authenticated carrier's exact single number and no merchant identity", () => {
		expect(
			evidence(
				"Your package was delivered",
				`Order #A123\nTracking number: ${UPS}`,
				"updates@notice.ups.com",
			),
		).toEqual({
			status: "delivered",
			shipments: [{ carrier: "UPS", tracking: UPS, status: "delivered" }],
		});
		expect(evidence("Your package was delivered", "Order #A123", "updates@ups.com")).toBeNull();
		expect(
			evidence("Your package was delivered", `Tracking: ${USPS}`, "updates@ups.com"),
		).toBeNull();
		expect(
			evidence("Your package was delivered", `${UPS}\n1Z0000000000000002`, "updates@ups.com"),
		).toBeNull();
	});

	it("uses validated tracking links and drops credentials or unknown host parameters", () => {
		const result = evidence(
			"Your order #A123 shipped",
			'<a href="https://www.fedex.com/fedextrack/?trknbr=' +
				FEDEX +
				'&amp;token=bad">Track</a>' +
				'<a href="https://www.ups.com.example.test/track?tracknum=' +
				UPS +
				'">Track</a>',
			SHOP,
			true,
		);
		expect(result?.shipments).toEqual([{ carrier: "FedEx", tracking: FEDEX, status: "shipped" }]);
		expect(JSON.stringify(result)).not.toContain("bad");
		expect(trackingUrl("FedEx", FEDEX)).toBe(`https://www.fedex.com/fedextrack/?trknbr=${FEDEX}`);
		expect(trackingUrl("UPS", FEDEX)).toBeUndefined();
		expect(trackingUrl("USPS", `${USPS}&token=bad`)).toBeUndefined();
	});

	it("keeps a sparse Amazon confirmation free of guessed product information", () => {
		expect(
			evidence(
				"Ordered: 2 items",
				`Order #${FIRST}\nItems: recommended products`,
				"order@payments.amazon.com",
			),
		).toEqual({
			merchantKey: "amazon.com",
			merchant: "Amazon",
			orderNumber: FIRST,
			itemCount: 2,
			status: "confirmed",
			shipments: [],
			orderUrl: `https://www.amazon.com/gp/your-account/order-details?orderID=${FIRST}`,
		});
	});

	it("recognizes conflicting plain-text order references and avoids links to other sites", () => {
		const e = evidence(
			"Shipped: 7 items",
			`Order #${FIRST}\nhttps://www.amazon.com/gp/r.html?url=summary%3ForderID%3D${SECOND}\nhttps://test.example/orders/000-0000000-0000003`,
			"orders@amazon.com",
		);
		expect(e).toMatchObject({
			shipmentOnly: true,
			possibleOrders: [FIRST, SECOND],
			itemCount: 7,
			shipments: [],
		});
		expect(e?.orderNumber).toBeUndefined();
	});

	it("treats a consolidated Amazon package with a conflicting printable order reference as a standalone shipment", () => {
		const result = evidence(
			"Shipped: 7 items",
			"<p>Order #" +
				FIRST +
				'</p><a href="https://www.amazon.com/progress-tracker/package?orderId=' +
				FIRST +
				'">Track package</a>' +
				'<a href="https://www.amazon.com/gp/your-account/summary?orderID=' +
				SECOND +
				'">Print summary</a>' +
				"<p>Tracking ID: TBA000000000001</p>",
			"shipment@example.amazon.com",
			true,
		);
		expect(result).toEqual({
			merchant: "Amazon",
			merchantKey: "amazon.com",
			shipmentOnly: true,
			possibleOrders: [FIRST, SECOND],
			itemCount: 7,
			status: "shipped",
			shipments: [
				{ carrier: "Amazon", tracking: "TBA000000000001", itemCount: 7, status: "shipped" },
			],
			orderUrl: "https://www.amazon.com/gp/your-account/order-history",
		});
	});
});

describe("ordinary mail stays in the message list", () => {
	it.each([
		["Your invoice is ready", "Invoice ID #123456"],
		["Invoice for order #123456", "Thank you for your order"],
		["Subscription confirmed", "Order #123456 confirmed"],
		["Reservation confirmed for order #123456", "Thanks for your purchase"],
		["Review your order #123456", "Your order was delivered"],
		["20% off your next order", "Order #123456 confirmed"],
		["New sign-in", "Order #123456 confirmed"],
		["Sign this document", "Order #123456 confirmed"],
		["Order #123456 confirmed", "Your verification code is 123456"],
		["Delivery Status Notification (Failure)", "Order #123456 shipped"],
		["Invitation: delivery", "Your order #123456 was delivered"],
		["Re: Order #123456 confirmed", "Can I change the address?"],
		["Your order", "Order #123456 will be delivered soon"],
		["Your order was delivered", "Order #123456\nOrder #654321"],
		["Order confirmation", "Order 2026-01-01"],
		["Your order was delivered", "--\nOrder number: 123456"],
		["Your order was delivered", "> Order number: 123456"],
		["Order confirmation", "Only an invoice id 123456"],
	])("rejects %s", (subject, body) => {
		expect(evidence(subject, body)).toBeNull();
	});

	it("ignores hidden, historical or malformed HTML", () => {
		expect(
			evidence(
				"Order confirmation",
				"<span hidden>Order #1234</span><footer>Order #3456</footer><blockquote>Order #5555</blockquote>",
				SHOP,
				true,
			),
		).toBeNull();
		expect(
			evidence(
				"Order confirmation",
				'<p>Order #1234</p><a href="https://store.test/orders/1234">Open',
				SHOP,
				true,
			),
		).toBeNull();
	});
});

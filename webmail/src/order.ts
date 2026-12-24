// SPDX-License-Identifier: AGPL-3.0-only
import type { OrderCard } from "./cards.js";
import { suspiciousLink } from "./sections.js";
import { button, dateLabel, el, icon } from "./ui.js";

// Keep destinations out of DOM attributes and preload hints. Always disclose the host.
function action(title: string, link: URL) {
	const item = button(
		`${title} at ${link.host}`,
		() => {
			if (suspiciousLink(link, "") && !confirm(`Open ${link.host} in a new tab?`)) return;
			window.open(link.href, "_blank", "noopener,noreferrer");
		},
		"text order-action",
		undefined,
		title,
	);
	item.append(el("small", "", link.host));
	return item;
}

function stage(status: OrderCard["status"]) {
	return el("span", status.alert ? "order-alert" : "", status.text);
}

export function orderView(
	order: OrderCard,
	current: string,
	openMessage: (emailId: string, threadId: string) => void,
) {
	const title = el("h2", "", el("bdi", "", order.title));
	if (order.status.text) title.append(stage(order.status));
	const info = el("div", "order-info", title);
	if (order.summary) info.append(el("bdi", "", order.summary));
	if (order.eta) info.append(el("div", "", "Expected ", el("bdi", "", order.eta)));
	const head = el("div", "order-row", icon("parcel"), info);
	if (order.link) head.append(action("View order", order.link));
	const card = el("section", "message-card order", head);

	for (const [i, shipment] of order.shipments.entries()) {
		const name = order.shipments.length > 1 ? `Package ${i + 1}` : "Package";
		const label = el("strong", "", name);
		if (shipment.carrier) label.append(" · ", el("bdi", "", shipment.carrier));
		const detail = el("div", "order-info", label);
		if (shipment.status.text) detail.append(" · ", stage(shipment.status));
		if (shipment.eta && shipment.eta !== order.eta)
			detail.append(el("div", "", "Expected ", el("bdi", "", shipment.eta)));
		detail.append(el("code", "", shipment.tracking));
		const row = el("div", "order-row", detail);
		if (shipment.link) row.append(action(`Track ${name.toLowerCase()}`, shipment.link));
		card.append(row);
	}

	const count = order.messages.length;
	if (count && (order.truncated || count > 1 || order.messages[0]?.emailId !== current)) {
		const title = `Order history · ${count} ${order.truncated ? "recent " : ""}message${count === 1 ? "" : "s"}`;
		const history = el("details", "order-history", el("summary", "", title));
		for (const message of order.messages) {
			const { emailId, threadId, subject, receivedAt, status } = message;
			const active = emailId === current;
			const row = el(active ? "div" : "button", "order-row");
			const when = el("time", "", dateLabel(receivedAt));
			when.dateTime = receivedAt;
			when.title = new Date(receivedAt).toLocaleString();
			const detail = el("span", "order-info", el("bdi", "cut", subject));
			if (status.text) detail.append(stage(status));
			if (active) {
				row.setAttribute("aria-current", "true");
				detail.append(status.text ? " · This message" : "This message");
			} else {
				row.setAttribute("type", "button");
				row.onclick = () => openMessage(emailId, threadId);
			}
			row.append(detail, when);
			history.append(row);
		}
		card.append(history);
	}
	return card;
}

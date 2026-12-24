// SPDX-License-Identifier: AGPL-3.0-only
export function required<T extends HTMLElement = HTMLElement>(id: string) {
	const element = document.getElementById(id);
	if (!element) throw new Error(`Missing #${id}`);
	return element as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	cls = "",
	...children: (Node | string)[]
) {
	const node = document.createElement(tag);
	node.className = cls;
	node.append(...children);
	return node;
}

const paths = {
	parcel: "M12 2 3 7v10l9 5 9-5V7l-9-5ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5v4",
	search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15 15l5.5 5.5",
	command: "M9 9H6a3 3 0 1 1 3-3v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H9",
	compose: "m4 16 12-12a2.83 2.83 0 0 1 4 4L8 20H4zM14 6l4 4",
	check: "m4 12 5 5L20 6",
	more: "M5 12h.1M12 12h.1M19 12h.1",
	star: "m12 2 3 6.4 7 1-5 5 1.1 7-6.1-3.3-6.1 3.3 1.1-7-5-5 7-1z",
	clip: "m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L12 3m5 12-5 5M6 15l9-9",
	label: "M3 4h11l7 8-7 8H3zM7 12h.1",
	trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7",
	reply: "m9 5-7 7 7 7M3 12h11q7 0 7 7",
	back: "M15 5l-7 7 7 7",
	up: "m5 15 7-7 7 7",
	down: "m5 9 7 7 7-7",
	close: "M6 6l12 12m0-12L6 18",
	refresh: "M20 10a8 8 0 1 0-.6 6M20 4v6h-6",
	inbox: "M2 12l4-8h12l4 8v7H2zM2 12h6l2 3h4l2-3h6",
	clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
	download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
	sidebar: "M3 4h18v16H3zM14 4v16",
};
export type Icon = keyof typeof paths;
export function icon(name: Icon) {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("class", `icon ${name}`);
	svg.setAttribute("aria-hidden", "true");
	const path = document.createElementNS(ns, "path");
	path.setAttribute("d", paths[name]);
	svg.append(path);
	return svg;
}

export function button(title: string, run: () => void, cls = "", image?: Icon, label = "") {
	const item = el("button", cls);
	item.type = "button";
	item.title = title;
	item.setAttribute("aria-label", title);
	if (image) item.append(icon(image));
	if (label || !image) item.append(el("span", "", label || title));
	item.onclick = run;
	return item;
}

export interface Action {
	name: string;
	run: () => void;
	key?: string;
	image?: Icon;
}
export function tool({ name, key, image, run }: Action, cls = "") {
	const item = button(name, run, `tool ${cls}`, image, name);
	if (key) {
		item.title = `${name} (${key})`;
		item.append(el("kbd", "", key));
	}
	return item;
}

const toast = required("toast");
let timer = 0;
let countdownTimer = 0;
let undo: (() => void) | undefined;
export function notify(
	message: string,
	action?: string,
	run?: () => void,
	countdownSeconds?: number,
) {
	clearTimeout(timer);
	clearInterval(countdownTimer);
	toast.hidden = false;
	const label = el("span", "", countdownSeconds ? `${message} (${countdownSeconds}s)` : message);
	toast.replaceChildren(label);
	undo = undefined;
	const close = () => {
		clearTimeout(timer);
		clearInterval(countdownTimer);
		toast.hidden = true;
		undo = undefined;
	};
	if (action && run) {
		const go = () => {
			close();
			run();
		};
		if (action === "Undo") undo = go;
		toast.append(button(action, go));
	}
	toast.append(button("Dismiss", close, "tiny", "close"));
	if (countdownSeconds && countdownSeconds > 0) {
		let left = countdownSeconds;
		countdownTimer = window.setInterval(() => {
			left--;
			if (left <= 0) {
				clearInterval(countdownTimer);
				label.textContent = message;
			} else {
				label.textContent = `${message} (${left}s)`;
			}
		}, 1000);
	}
	timer = window.setTimeout(
		close,
		countdownSeconds ? countdownSeconds * 1000 + 200 : run ? 10000 : 5500,
	);
}
export function undoAction() {
	undo?.();
}
export function report(error: unknown) {
	notify(error instanceof Error ? error.message : "Could not load mail.");
}

export const palette = required<HTMLDialogElement>("palette");
palette.onclick = (e) => {
	if (e.target === palette) {
		const box = palette.getBoundingClientRect();
		if (
			e.clientX < box.left ||
			e.clientX > box.right ||
			e.clientY < box.top ||
			e.clientY > box.bottom
		)
			palette.close();
	}
};

export function menu(
	title: string,
	actions: Action[],
	search?: (value: string) => void,
	initial = "",
) {
	palette.setAttribute("aria-label", title);
	const input = el("input");
	input.type = "text";
	input.placeholder = title;
	input.setAttribute("aria-label", title);
	input.value = initial;
	input.autocomplete = "off";
	const field = el(
		"div",
		"field",
		icon(search ? "search" : "command"),
		input,
		button("Close", () => palette.close(), "tiny", "close"),
	);
	const result = el("div", "options");
	palette.replaceChildren(field, result);
	let index = 0;
	function mark() {
		for (const [i, row] of Array.from(result.children).entries())
			row.classList.toggle("current", i === index);
		result.children[index]?.scrollIntoView({ block: "nearest" });
	}
	function refresh() {
		result.replaceChildren();
		const q = input.value.trim();
		const matches =
			search && q
				? [
						{
							name: `Search for “${q}”`,
							run: () => search(q),
							image: "search" as const,
							key: "↵",
						},
					]
				: actions.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()));
		for (const a of matches) {
			const row = tool({
				...a,
				run: () => {
					palette.close();
					a.run();
				},
			});
			result.append(row);
		}
		if (!matches.length) result.append(el("p", "hint", "No matching commands"));
		index = 0;
		mark();
	}
	input.oninput = refresh;
	input.onkeydown = (event) => {
		const count = result.querySelectorAll("button").length;
		if (!count || event.isComposing) return;
		if (event.key === "Enter") {
			event.preventDefault();
			result.querySelectorAll("button")[index]?.click();
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			index = (index + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
			mark();
		}
	};
	refresh();
	if (!palette.open) palette.showModal();
	input.focus();
	input.select();
}

export function dateLabel(value: string) {
	const date = new Date(value);
	return date.toDateString() === new Date().toDateString()
		? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
		: date.toLocaleDateString([], { month: "short", day: "numeric" });
}
export function groupLabel(value: string) {
	const date = new Date(value);
	const start = new Date();
	start.setHours(0, 0, 0, 0);
	if (date >= start) return "Today";
	const monday = new Date(start);
	monday.setDate(start.getDate() - ((start.getDay() + 6) % 7));
	start.setDate(start.getDate() - 1);
	if (date >= start) return "Yesterday";
	if (date >= monday) return "This Week";
	monday.setDate(monday.getDate() - 7);
	if (date >= monday) return "Last Week";
	return date.toLocaleDateString([], {
		month: "long",
		...(date.getFullYear() !== start.getFullYear() ? { year: "numeric" } : {}),
	});
}

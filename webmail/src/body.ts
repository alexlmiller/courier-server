// SPDX-License-Identifier: AGPL-3.0-only
import { canFold, type Line, type Marker, markerFor, sections } from "./sections.js";
import type { Email } from "./types.js";

// Parse only inside an inert template. Rebuild a small semantic subset from scratch.
// No original nodes, styles, resources or attributes are attached to the page.
const safe = new Set([
	"p",
	"div",
	"span",
	"b",
	"i",
	"strong",
	"em",
	"u",
	"s",
	"br",
	"pre",
	"code",
	"blockquote",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"ol",
	"ul",
	"li",
	"hr",
	"sub",
	"sup",
	"table",
	"tbody",
	"thead",
	"tr",
	"th",
	"td",
]);
const skip = new Set([
	"head",
	"style",
	"script",
	"svg",
	"math",
	"template",
	"iframe",
	"object",
	"noscript",
	"title",
	"form",
	"video",
	"audio",
]);

function webUrl(value: string) {
	try {
		const url = new URL(value);
		if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password)
			return url;
	} catch {}
}

function link(url: URL, text: string) {
	// A button prevents automatic link previews, speculative navigations and DNS lookups.
	const button = document.createElement("button");
	button.type = "button";
	button.className = "message-link";
	button.title = url.href;
	button.textContent = text.trim() || url.href;
	button.onclick = () => {
		if (confirm(`Open this link in a new tab?\n\n${url.href}`))
			window.open(url.href, "_blank", "noopener,noreferrer");
	};
	return button;
}

function markup(value: string, markers?: WeakMap<Node, Marker>) {
	const source = document.createElement("template");
	source.innerHTML = value;
	const result = document.createDocumentFragment();
	function visit(input: Node, parent: DocumentFragment | HTMLElement, depth: number) {
		if (input.nodeType === Node.TEXT_NODE) {
			parent.append(input.textContent ?? "");
			return;
		}
		if (!(input instanceof Element)) return;
		const tag = input.localName;
		if (skip.has(tag) || input.hasAttribute("hidden")) return;
		if (tag === "img") {
			parent.append(input.getAttribute("alt") || "");
			return;
		}
		if (tag === "a") {
			const url = webUrl(input.getAttribute("href") || "");
			if (url) {
				parent.append(link(url, input.textContent ?? ""));
				return;
			}
		}
		if (depth > 60) {
			parent.append(input.textContent ?? "");
			return;
		}
		const out = safe.has(tag) ? document.createElement(tag) : parent;
		if (out !== parent) {
			parent.append(out);
			if (markers) {
				const marker = markerFor(
					tag,
					input.id,
					[input.getAttribute("class"), input.getAttribute("data-smartmail")]
						.filter(Boolean)
						.join(" "),
					input.getAttribute("type") || "",
				);
				if (marker) markers.set(out, marker);
			}
		}
		for (const child of input.childNodes) visit(child, out, depth + 1);
	}
	for (const child of source.content.childNodes) visit(child, result, 0);
	return result;
}

function parts(email: Email, html: boolean) {
	return (
		(html ? email.htmlBody : email.textBody)?.flatMap((part) => {
			const value = email.bodyValues?.[part.partId];
			return value && part.type === (html ? "text/html" : "text/plain") ? [value] : [];
		}) ?? []
	);
}

export function plainText(email: Email) {
	const plain = parts(email, false)
		.map((v) => v.value)
		.join("\n");
	if (plain.trim()) return plain;
	const result = markup(
		parts(email, true)
			.map((v) => v.value)
			.join("\n"),
	);
	for (const item of result.querySelectorAll("br,p,div,li,tr,blockquote,h1,h2,h3"))
		item.after("\n");
	for (const item of result.querySelectorAll("button"))
		if (item.title !== item.textContent) item.after(` <${item.title}>`);
	return result.textContent?.trim() || "";
}

function linkify(el: HTMLElement, text: string) {
	let pos = 0;
	for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
		const href = match[0].replace(/[),.;!?]+$/, "");
		const url = webUrl(href);
		if (!url) continue;
		el.append(text.slice(pos, match.index), link(url, href));
		pos = match.index + href.length;
	}
	el.append(text.slice(pos));
}

function folds(
	el: HTMLElement,
	signature?: DocumentFragment | string,
	history?: DocumentFragment | string,
) {
	if (!signature && !history) return;
	const group = document.createElement("div");
	group.className = "message-folds";
	for (const [label, content] of [
		["Signature", signature],
		["Quoted history", history],
	] as const) {
		if (!content) continue;
		const details = document.createElement("details");
		const summary = document.createElement("summary");
		summary.textContent = label;
		details.append(summary);
		if (typeof content === "string") linkify(details, content);
		else details.append(content);
		group.append(details);
	}
	el.append(group);
}

function plainBody(el: HTMLElement, text: string, email: Email) {
	const lines = text.split(/\r\n?|\n/);
	const { signature, history } = sections(
		lines.map((text) => ({ text })),
		email,
	);
	if (signature === undefined && history === undefined) return linkify(el, text);
	linkify(
		el,
		lines
			.slice(0, signature ?? history)
			.join("\n")
			.trimEnd(),
	);
	folds(
		el,
		signature === undefined ? undefined : lines.slice(signature, history).join("\n").trimEnd(),
		history === undefined ? undefined : lines.slice(history).join("\n"),
	);
}

function foldMarkup(el: HTMLElement, markers: WeakMap<Node, Marker>, email: Email) {
	const lines: (Line & { node: Node })[] = [];
	let layout = false;
	let current: (typeof lines)[number] | undefined;
	function read(node: Node, parent?: Marker) {
		if (layout) return;
		const tag = node instanceof Element ? node.localName : "";
		let marker = parent ?? markers.get(node);
		// A signature can itself be a table or a Thunderbird pre. Leave other
		// table layouts and code samples alone.
		if (/^(?:table|pre|code)$/.test(tag) && marker !== "signature") {
			layout = true;
			return;
		}
		// Gmail sometimes wraps inline answers and multiple quotes in one div.
		if (
			!parent &&
			marker === "quote" &&
			tag === "div" &&
			node instanceof Element &&
			node.querySelector("blockquote")
		)
			marker = undefined;
		const block = /^(?:p|div|li|br|hr|h[1-6]|blockquote|table|pre)$/.test(tag);
		if (block) current = undefined;
		if (node.nodeType === Node.TEXT_NODE || tag === "button" || tag === "hr") {
			const text = node.textContent ?? "";
			if (!current && (text.trim() || marker === "rule")) {
				current = { text: "", marker, node };
				lines.push(current);
			}
			if (current) {
				if (text.trim() && current.marker !== marker) current.marker = undefined;
				current.text += text;
			}
		} else {
			for (const child of node.childNodes) read(child, marker);
		}
		if (block) current = undefined;
	}
	read(el);
	if (layout) return;
	const { signature, history } = sections(lines, email);
	function takeTail(index?: number) {
		if (index === undefined) return;
		let node = lines[index]?.node;
		if (!node) return;
		while (node.parentNode && node.parentNode !== el && !node.previousSibling)
			node = node.parentNode;
		const range = document.createRange();
		range.selectNodeContents(el);
		range.setStartBefore(node);
		return range.extractContents();
	}
	// Move only already-sanitized nodes, last section first. Keep link handlers intact.
	const quote = takeTail(history);
	const sign = takeTail(signature);
	if (quote || sign) {
		// Mail clients often leave several empty lines above a signature.
		while (el.lastChild && !el.lastChild.textContent?.trim() && el.lastChild.nodeName !== "HR")
			el.lastChild.remove();
	}
	folds(el, sign, quote);
}

export function body(email: Email) {
	const el = document.createElement("div");
	el.className = "message-body";
	const html = parts(email, true);
	const useHtml = html.some((p) => p.value.trim());
	const selected = useHtml ? html : parts(email, false);
	const incomplete = selected.some((v) => v.isTruncated || v.isEncodingProblem);
	const fold =
		!incomplete &&
		selected.length === 1 &&
		selected[0] &&
		selected[0].value.length < 256_000 &&
		canFold(email);
	if (useHtml) {
		const markers = fold ? new WeakMap<Node, Marker>() : undefined;
		el.append(markup(html.map((p) => p.value).join("\n"), markers));
		if (markers) foldMarkup(el, markers, email);
	}
	if (!el.textContent?.trim()) {
		el.replaceChildren();
		el.classList.add("plain");
		const text = plainText(email) || email.preview || "This message has no text.";
		if (!useHtml && fold) plainBody(el, text, email);
		else linkify(el, text);
	}
	if (incomplete) {
		const warning = document.createElement("p");
		warning.className = "warning";
		warning.textContent = "Some of this message could not be displayed.";
		el.append(warning);
	}
	return el;
}

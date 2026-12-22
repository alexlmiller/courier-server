// SPDX-License-Identifier: AGPL-3.0-only
import type { Client } from "./client.js";
import {
	canFold,
	type Line,
	type Marker,
	markerFor,
	sections,
	suspiciousLink,
} from "./sections.js";
import type { Attachment, Email } from "./types.js";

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

export { suspiciousLink };

function link(url: URL, text: string) {
	const anchor = document.createElement("a");
	anchor.className = "message-link";
	anchor.href = url.href;
	anchor.target = "_blank";
	anchor.rel = "noopener noreferrer";
	anchor.referrerPolicy = "no-referrer";
	anchor.dataset.href = url.href;
	anchor.title = url.href;
	anchor.textContent = text.trim() || url.href;
	if (suspiciousLink(url, text)) {
		anchor.onclick = (e) => {
			if (!confirm(`This link points to ${url.hostname}:\n\n${url.href}\n\nOpen in a new tab?`)) {
				e.preventDefault();
			}
		};
	}
	return anchor;
}

interface ImageContext {
	cidMap: Map<string, Attachment>;
	client?: Pick<Client, "blobUrl"> | undefined;
	remotePlaceholders: HTMLElement[];
}

function normalizeCid(raw: string): string {
	return raw.trim().replace(/^cid:/i, "").replace(/^<|>$/g, "").toLowerCase();
}

function markup(value: string, markers?: WeakMap<Node, Marker>, images?: ImageContext) {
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
			const src = (input.getAttribute("src") || "").trim();
			const alt = input.getAttribute("alt") || "";
			if (images && /^cid:/i.test(src)) {
				const part = images.cidMap.get(normalizeCid(src));
				if (part?.blobId && images.client?.blobUrl) {
					const img = document.createElement("img");
					img.className = "inline-image";
					img.alt = alt;
					img.loading = "lazy";
					parent.append(img);
					void images.client
						.blobUrl(part.blobId, part.type)
						.then((url) => {
							if (img.isConnected) img.src = url;
							else URL.revokeObjectURL(url);
						})
						.catch(() => {
							if (alt) img.replaceWith(document.createTextNode(alt));
							else img.remove();
						});
					return;
				}
			} else if (images && /^https:\/\//i.test(src)) {
				const remote = webUrl(src);
				if (remote) {
					// Never auto-fetch remote images: hold as an inert placeholder until user opts in.
					const slot = document.createElement("span");
					slot.className = "remote-img-placeholder";
					slot.dataset.src = remote.href;
					slot.dataset.alt = alt;
					if (alt) slot.textContent = alt;
					images.remotePlaceholders.push(slot);
					parent.append(slot);
					return;
				}
			}
			if (alt) parent.append(alt);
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

/**
 * Sanitizes HTML for loading into the contenteditable composer: preserves formatting tags
 * (paragraphs, line breaks, bold, italic, underline, strike, lists, blockquotes, links)
 * while stripping scripts, styles, remote images, and arbitrary attributes.
 */
export function sanitizeEditableHtml(value: string): string {
	const editableTags = new Set([
		"p",
		"div",
		"br",
		"b",
		"strong",
		"i",
		"em",
		"u",
		"s",
		"ul",
		"ol",
		"li",
		"blockquote",
		"code",
		"pre",
	]);
	const source = document.createElement("template");
	source.innerHTML = value;
	const host = document.createElement("div");
	function walk(input: Node, parent: HTMLElement, depth: number) {
		if (input.nodeType === Node.TEXT_NODE) {
			parent.append(input.textContent ?? "");
			return;
		}
		if (!(input instanceof Element) || depth > 50) return;
		const tag = input.localName;
		if (skip.has(tag) || input.hasAttribute("hidden")) return;
		if (tag === "img") {
			const alt = input.getAttribute("alt");
			if (alt) parent.append(alt);
			return;
		}
		if (tag === "a") {
			const url = webUrl(input.getAttribute("href") || "");
			if (url) {
				const a = document.createElement("a");
				a.href = url.href;
				a.rel = "noopener noreferrer";
				a.textContent = input.textContent?.trim() || url.href;
				parent.append(a);
				return;
			}
		}
		const target = editableTags.has(tag) ? document.createElement(tag) : parent;
		if (target !== parent) parent.append(target);
		for (const child of input.childNodes) walk(child, target, depth + 1);
	}
	for (const child of source.content.childNodes) walk(child, host, 0);
	return host.innerHTML;
}

export function htmlParts(email: Email): string {
	return parts(email, true)
		.map((v) => v.value)
		.join("\n");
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
	for (const item of result.querySelectorAll<HTMLElement>("a,button"))
		if (item.title && item.title !== item.textContent) item.after(` <${item.title}>`);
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

function fold(el: HTMLElement, content: DocumentFragment | string) {
	const details = document.createElement("details");
	details.className = "message-fold";
	const summary = document.createElement("summary");
	summary.setAttribute("aria-label", "Show full message");
	details.ontoggle = () => {
		summary.setAttribute("aria-label", details.open ? "Collapse message" : "Show full message");
	};
	details.append(summary);
	if (typeof content === "string") linkify(details, content);
	else details.append(content);
	el.append(details);
}

function plainBody(el: HTMLElement, text: string, email: Email) {
	const lines = text.split(/\r\n?|\n/);
	const { signature, history } = sections(
		lines.map((text) => ({ text })),
		email,
	);
	const start = signature ?? history;
	if (start === undefined) return linkify(el, text);
	linkify(el, lines.slice(0, start).join("\n").trimEnd());
	fold(el, lines.slice(start).join("\n"));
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
		if (node.nodeType === Node.TEXT_NODE || tag === "a" || tag === "button" || tag === "hr") {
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
	const start = signature ?? history;
	if (start === undefined) return;
	let node = lines[start]?.node;
	if (!node) return;
	// Move a single sanitized tail, preserving the original order and link handlers.
	while (node.parentNode && node.parentNode !== el && !node.previousSibling) node = node.parentNode;
	const range = document.createRange();
	range.selectNodeContents(el);
	range.setStartBefore(node);
	const tail = range.extractContents();
	while (el.lastChild && !el.lastChild.textContent?.trim() && el.lastChild.nodeName !== "HR")
		el.lastChild.remove();
	fold(el, tail);
}

export function body(email: Email, client?: Pick<Client, "blobUrl">) {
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
	const cidMap = new Map<string, Attachment>();
	for (const part of email.attachments ?? []) {
		if (part.cid) cidMap.set(normalizeCid(part.cid), part);
	}
	const images: ImageContext = { cidMap, client, remotePlaceholders: [] };
	if (useHtml) {
		const markers = fold ? new WeakMap<Node, Marker>() : undefined;
		el.append(markup(html.map((p) => p.value).join("\n"), markers, images));
		if (markers) foldMarkup(el, markers, email);
	}
	if (images.remotePlaceholders.length > 0) {
		const bar = document.createElement("div");
		bar.className = "remote-images-bar";
		const count = images.remotePlaceholders.length;
		const label = document.createElement("span");
		label.textContent =
			count === 1
				? "1 remote image hidden for privacy."
				: `${count} remote images hidden for privacy.`;
		const loadBtn = document.createElement("button");
		loadBtn.type = "button";
		loadBtn.className = "text";
		loadBtn.textContent = "Load remote images";
		loadBtn.onclick = () => {
			for (const slot of images.remotePlaceholders) {
				const src = slot.dataset.src;
				if (!src || !slot.isConnected) continue;
				const img = document.createElement("img");
				img.className = "inline-image";
				img.referrerPolicy = "no-referrer";
				img.loading = "lazy";
				img.alt = slot.dataset.alt || "";
				img.src = src;
				slot.replaceWith(img);
			}
			bar.remove();
		};
		bar.append(label, loadBtn);
		el.prepend(bar);
	}
	if (!el.textContent?.trim() && !el.querySelector("img")) {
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

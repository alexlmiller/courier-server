// SPDX-License-Identifier: AGPL-3.0-only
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

function markup(value: string) {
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
		if (out !== parent) parent.append(out);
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

export function body(email: Email) {
	const el = document.createElement("div");
	el.className = "message-body";
	const html = parts(email, true);
	const useHtml = html.some((p) => p.value.trim());
	if (useHtml) el.append(markup(html.map((p) => p.value).join("\n")));
	if (!el.textContent?.trim()) {
		el.replaceChildren();
		el.classList.add("plain");
		const text = plainText(email) || email.preview || "This message has no text.";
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
	if (parts(email, useHtml).some((v) => v.isTruncated || v.isEncodingProblem)) {
		const warning = document.createElement("p");
		warning.className = "warning";
		warning.textContent = "Some of this message could not be displayed.";
		el.append(warning);
	}
	return el;
}

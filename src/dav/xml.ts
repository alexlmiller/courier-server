// SPDX-License-Identifier: AGPL-3.0-only
// A small namespace-aware XML reader for WebDAV request bodies (PROPFIND, PROPPATCH, REPORT,
// MKCALENDAR, MKCOL) and a writer for multistatus responses. Workers have no DOMParser. DTDs and
// entity declarations are rejected; only the five predefined entities and character references
// are decoded.

export interface XmlElement {
	/** Namespace URI ("" when none). */
	ns: string;
	/** Local name. */
	name: string;
	attrs: Record<string, string>;
	children: XmlElement[];
	text: string;
}

export const NS = {
	DAV: "DAV:",
	CALDAV: "urn:ietf:params:xml:ns:caldav",
	CARDDAV: "urn:ietf:params:xml:ns:carddav",
	CS: "http://calendarserver.org/ns/",
	APPLE: "http://apple.com/ns/ical/",
} as const;

export class XmlError extends Error {}

/** An XML name without a colon (NCName), ASCII only. Element and attribute names must match. */
const NCNAME = /^[A-Za-z_][\w.-]*$/;

/** True for a code point XML 1.0 allows in a document (section 2.2). */
function xmlChar(cp: number): boolean {
	return (
		cp === 0x9 ||
		cp === 0xa ||
		cp === 0xd ||
		(cp >= 0x20 && cp <= 0xd7ff) ||
		(cp >= 0xe000 && cp <= 0xfffd) ||
		(cp >= 0x10000 && cp <= 0x10ffff)
	);
}

function decode(s: string): string {
	if (/&(?!(?:#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);)/i.test(s))
		throw new XmlError("bad reference");
	return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
		const l = e.toLowerCase();
		if (l === "amp") return "&";
		if (l === "lt") return "<";
		if (l === "gt") return ">";
		if (l === "quot") return '"';
		if (l === "apos") return "'";
		const cp = l.startsWith("#x")
			? Number.parseInt(l.slice(2), 16)
			: Number.parseInt(l.slice(1), 10);
		if (!xmlChar(cp)) throw new XmlError(`character reference &${e}; is not allowed`);
		return String.fromCodePoint(cp);
	});
}

/** Checks a prefixed name: `NCName` or `NCName:NCName`. */
function checkQName(q: string): void {
	const parts = q.split(":");
	if (parts.length > 2 || !parts.every((p) => NCNAME.test(p))) throw new XmlError(`bad name ${q}`);
}

const MAX_DEPTH = 64;

const ROOT_SCOPE: Record<string, string> = Object.assign(Object.create(null), {
	xml: "http://www.w3.org/XML/1998/namespace",
});

/** Parses a document and returns its root element. */
export function parseXml(input: string): XmlElement {
	let i = 0;
	const stack: { el: XmlElement; scope: Record<string, string>; qname: string }[] = [];
	let root: XmlElement | null = null;
	const resolve = (prefixed: string, scope: Record<string, string>, isAttr: boolean) => {
		const c = prefixed.indexOf(":");
		const prefix = c < 0 ? "" : prefixed.slice(0, c);
		const name = c < 0 ? prefixed : prefixed.slice(c + 1);
		if (isAttr && c < 0) return { ns: "", name };
		// The scope chain ends in a null-prototype object, so no built-in property can resolve.
		const ns = scope[prefix];
		if (ns === undefined) {
			if (prefix) throw new XmlError(`unbound prefix ${prefix}`);
			return { ns: "", name };
		}
		return { ns, name };
	};
	const top = () => stack[stack.length - 1];
	while (i < input.length) {
		const lt = input.indexOf("<", i);
		if (lt < 0) {
			if (input.slice(i).trim() && !stack.length) throw new XmlError("text outside root");
			break;
		}
		{
			const t = top();
			if (lt > i && t) t.el.text += decode(input.slice(i, lt));
		}
		if (input.startsWith("<!--", lt)) {
			// The terminator can't share the opener's dashes: `<!--->` is unterminated.
			const end = input.indexOf("-->", lt + 4);
			if (end < 0) throw new XmlError("unterminated comment");
			i = end + 3;
			continue;
		}
		if (input.startsWith("<![CDATA[", lt)) {
			const end = input.indexOf("]]>", lt + 9);
			if (end < 0) throw new XmlError("unterminated CDATA");
			{
				const t = top();
				if (t) t.el.text += input.slice(lt + 9, end);
			}
			i = end + 3;
			continue;
		}
		if (input.startsWith("<?", lt)) {
			// A processing instruction needs a target: `<?>` is malformed.
			if (!/^<\?[^\s?>]/.test(input.slice(lt, lt + 3)))
				throw new XmlError("processing instruction without a target");
			const end = input.indexOf("?>", lt + 2);
			if (end < 0) throw new XmlError("unterminated processing instruction");
			i = end + 2;
			continue;
		}
		if (input.startsWith("<!", lt)) throw new XmlError("DTDs are not accepted");
		// The tag ends at the first ">" outside a quoted attribute value.
		let gt = -1;
		let quote = "";
		for (let j = lt + 1; j < input.length; j++) {
			const c = input[j];
			if (quote) {
				if (c === quote) quote = "";
			} else if (c === '"' || c === "'") quote = c;
			else if (c === ">") {
				gt = j;
				break;
			}
		}
		if (gt < 0) throw new XmlError("unterminated tag");
		const raw = input.slice(lt + 1, gt);
		i = gt + 1;
		if (raw.startsWith("/")) {
			const top = stack.pop();
			if (!top || top.qname !== raw.slice(1).trim()) throw new XmlError("mismatched end tag");
			continue;
		}
		const selfClosing = raw.endsWith("/");
		const body = selfClosing ? raw.slice(0, -1) : raw;
		const m = /^([^\s/>]+)/.exec(body);
		if (!m) throw new XmlError("bad tag");
		const qname = m[1] as string;
		checkQName(qname);
		// An element shares its parent's scope unless it declares a prefix; a declaring element
		// gets a child scope chained to the parent's, so nothing is copied per element.
		const parentScope = top()?.scope ?? ROOT_SCOPE;
		let scope = parentScope;
		const declare = (prefix: string, uri: string) => {
			if (scope === parentScope) scope = Object.create(parentScope) as Record<string, string>;
			scope[prefix] = uri;
		};
		const rawAttrs: [string, string][] = [];
		// One pass over the attribute text: each match starts where the last ended.
		const attrText = body.slice(qname.length);
		const attrRe = /\s*([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
		let at = 0;
		const rest = (i: number) => {
			while (i < attrText.length && /\s/.test(attrText[i] as string)) i++;
			return i < attrText.length;
		};
		while (rest(at)) {
			attrRe.lastIndex = at;
			const a = attrRe.exec(attrText);
			if (!a) throw new XmlError("bad attribute");
			at = attrRe.lastIndex;
			const value = decode(a[2] ?? a[3] ?? "");
			const n = a[1] as string;
			checkQName(n);
			if (n === "xmlns") declare("", value);
			else if (n.startsWith("xmlns:")) {
				// Namespaces in XML 1.0 section 3: a prefix can't be bound to the empty name.
				if (!value) throw new XmlError("empty namespace for a prefix");
				declare(n.slice(6), value);
			} else rawAttrs.push([n, value]);
		}
		const { ns, name } = resolve(qname, scope, false);
		const attrs: Record<string, string> = {};
		for (const [n, v] of rawAttrs) attrs[resolve(n, scope, true).name] = v;
		const el: XmlElement = { ns, name, attrs, children: [], text: "" };
		const parent = top();
		if (parent) parent.el.children.push(el);
		else if (root) throw new XmlError("more than one root");
		else root = el;
		if (!selfClosing) {
			if (stack.length >= MAX_DEPTH) throw new XmlError("too deep");
			stack.push({ el, scope, qname });
		}
	}
	if (stack.length || !root) throw new XmlError("incomplete document");
	return root;
}

export function child(
	el: XmlElement | undefined,
	ns: string,
	name: string,
): XmlElement | undefined {
	return el?.children.find((c) => c.ns === ns && c.name === name);
}

export function children(el: XmlElement | undefined, ns: string, name: string): XmlElement[] {
	return el?.children.filter((c) => c.ns === ns && c.name === name) ?? [];
}

/** Escapes text for XML 1.0 and drops characters it can't carry (controls, U+FFFE/F, lone
 * surrogates), so outside calendar data can't make a response unparseable. */
export function escapeXml(s: string): string {
	return s
		.replace(
			/[^\P{Cc}\t\n\r]|[\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
			"",
		)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

const PREFIX: Record<string, string> = {
	[NS.DAV]: "d",
	[NS.CALDAV]: "c",
	[NS.CARDDAV]: "card",
	[NS.CS]: "cs",
	[NS.APPLE]: "ical",
};

/** `{ns}name` key for a property. */
export const key = (ns: string, name: string) => `{${ns}}${name}`;

/** Splits a `{ns}name` key at its last `}`: a name never contains one, a namespace URI may. */
export function parseKey(k: string): { ns: string; name: string } {
	const end = k.startsWith("{") ? k.lastIndexOf("}") : -1;
	return end > 0 ? { ns: k.slice(1, end), name: k.slice(end + 1) } : { ns: "", name: k };
}

/** Opening and closing tags for a property in a multistatus body. */
export function tag(k: string, inner: string | null): string {
	const { ns, name } = parseKey(k);
	if (!NCNAME.test(name)) throw new XmlError(`bad property name ${name}`);
	const p = Object.hasOwn(PREFIX, ns) ? PREFIX[ns] : undefined;
	// No namespace: an unprefixed name, since `xmlns:x=""` is not allowed (Namespaces in XML 1.0
	// section 3) and the response declares no default namespace.
	const qn = p ? `${p}:${name}` : ns ? `x:${name}` : name;
	const decl = p || !ns ? "" : ` xmlns:x="${escapeXml(ns)}"`;
	return inner === null || inner === "" ? `<${qn}${decl}/>` : `<${qn}${decl}>${inner}</${qn}>`;
}

export const ROOT_NS = Object.entries(PREFIX)
	.map(([ns, p]) => `xmlns:${p}="${ns}"`)
	.join(" ");

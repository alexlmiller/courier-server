// SPDX-License-Identifier: AGPL-3.0-only
// A small iCalendar content-line tree (RFC 5545 section 3.1) for scheduling, which only needs to
// read and rewrite a few properties. Unknown lines pass through unchanged. Time math lives in
// mailcore (calcard).
import { unfold } from "./vcard";

export interface Prop {
	name: string;
	params: [string, string][];
	value: string;
}

export interface Comp {
	name: string;
	props: Prop[];
	children: Comp[];
}

function splitParams(head: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quoted = false;
	for (const ch of head) {
		if (ch === '"') quoted = !quoted;
		if (ch === ";" && !quoted) {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	out.push(cur);
	return out;
}

export function parseProp(line: string): Prop {
	let quoted = false;
	let colon = -1;
	for (let i = 0; i < line.length; i++) {
		if (line[i] === '"') quoted = !quoted;
		else if (line[i] === ":" && !quoted) {
			colon = i;
			break;
		}
	}
	const head = colon < 0 ? line : line.slice(0, colon);
	const [rawName = "", ...rawParams] = splitParams(head);
	return {
		name: (rawName.split(".").pop() ?? rawName).toUpperCase(),
		params: rawParams.map((p) => {
			const eq = p.indexOf("=");
			const v = eq < 0 ? "" : p.slice(eq + 1);
			return [
				(eq < 0 ? p : p.slice(0, eq)).toUpperCase(),
				v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v,
			];
		}),
		value: colon < 0 ? "" : line.slice(colon + 1),
	};
}

/** Largest calendar or address object stored, in bytes (CALDAV:max-resource-size). */
export const MAX_RESOURCE_BYTES = 1_000_000;

/** Calendar text this parser can't read: bad data, never a reason to retry. */
export class CalendarSyntaxError extends Error {}

/** Parses one VCALENDAR. Throws CalendarSyntaxError on unbalanced BEGIN/END. */
export function parseCal(text: string): Comp {
	const stack: Comp[] = [];
	let root: Comp | null = null;
	for (const line of unfold(text)) {
		const p = parseProp(line);
		if (p.name === "BEGIN") {
			const c: Comp = { name: p.value.trim().toUpperCase(), props: [], children: [] };
			if (stack.length) stack[stack.length - 1]?.children.push(c);
			else if (root) throw new CalendarSyntaxError("more than one VCALENDAR");
			else root = c;
			stack.push(c);
		} else if (p.name === "END") {
			if (stack.pop()?.name !== p.value.trim().toUpperCase())
				throw new CalendarSyntaxError("mismatched END");
		} else stack[stack.length - 1]?.props.push(p);
	}
	if (!root || stack.length || root.name !== "VCALENDAR")
		throw new CalendarSyntaxError("not a VCALENDAR");
	return root;
}

function quote(v: string): string {
	return /[:;,]/.test(v) ? `"${v}"` : v;
}

/** Folds at 75 octets without splitting a UTF-8 sequence (RFC 5545 section 3.1). */
function fold(line: string): string {
	const bytes = new TextEncoder().encode(line);
	if (bytes.length <= 75) return line;
	const out: string[] = [];
	let cur = "";
	let size = 0;
	let limit = 75;
	for (const ch of line) {
		const cp = ch.codePointAt(0) ?? 0;
		const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
		if (size + n > limit) {
			out.push(cur);
			cur = "";
			size = 0;
			limit = 74;
		}
		cur += ch;
		size += n;
	}
	out.push(cur);
	return out.join("\r\n ");
}

export function writeProp(p: Prop): string {
	const params = p.params.map(([k, v]) => `;${k}=${quote(v)}`).join("");
	return fold(`${p.name}${params}:${p.value}`);
}

export function writeCal(c: Comp): string {
	const lines: string[] = [];
	const walk = (x: Comp) => {
		lines.push(`BEGIN:${x.name}`);
		for (const p of x.props) lines.push(writeProp(p));
		for (const ch of x.children) walk(ch);
		lines.push(`END:${x.name}`);
	};
	walk(c);
	return `${lines.join("\r\n")}\r\n`;
}

export function clone<T>(x: T): T {
	return structuredClone(x);
}

export function prop(c: Comp, name: string): Prop | undefined {
	return c.props.find((p) => p.name === name);
}

export function param(p: Prop | undefined, name: string): string | undefined {
	return p?.params.find(([k]) => k === name)?.[1];
}

export function setParam(p: Prop, name: string, value: string | null): void {
	p.params = p.params.filter(([k]) => k !== name);
	if (value !== null) p.params.push([name, value]);
}

/** Replaces every `name` property with one value (or removes it when `value` is null). */
export function setProp(
	c: Comp,
	name: string,
	value: string | null,
	params: [string, string][] = [],
): void {
	const at = c.props.findIndex((p) => p.name === name);
	c.props = c.props.filter((p) => p.name !== name);
	if (value === null) return;
	const next = { name, params, value };
	if (at < 0) c.props.push(next);
	else c.props.splice(at, 0, next);
}

/** A calendar user address as a lowercased email, from `mailto:` (case-insensitive). */
export function address(value: string | undefined): string | null {
	if (!value) return null;
	const v = value.trim();
	if (!/^mailto:/i.test(v)) return null;
	const email = v.slice(7).toLowerCase();
	// It ends up in a mail header: nothing that could end the address or start another, and one
	// local part and domain, without the `?` header fields a mailto URI may carry (RFC 6068).
	return /^[^@]+@[^@]+$/.test(email) && !/[\s\p{Cc}<>,;"?]/u.test(email) ? email : null;
}

export function utcStamp(ms: number): string {
	return new Date(ms)
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}/, "");
}

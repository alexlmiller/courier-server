// SPDX-License-Identifier: AGPL-3.0-only
// TypeScript side of the Rust/WASM mailcore. Buffers cross the boundary as
// `[u32 LE length][u8 status][bytes]`: status 0 is a result, 1 an error message (mailcore/src/lib.rs).
import { __mc_reset, initSync } from "./gen/mailcore.js";
import wasmModule from "./gen/mailcore_bg.wasm";

interface Exports {
	memory: WebAssembly.Memory;
	mc_alloc(len: number): number;
	mc_free(ptr: number, len: number): void;
	mc_parse(ptr: number, len: number, maxText: number, maxParsed: number): number;
	mc_parse_outbound(ptr: number, len: number): number;
	mc_body_value(ptr: number, len: number, partId: number, maxBytes: number): number;
	mc_part_bytes(ptr: number, len: number, partId: number): number;
	mc_nested_part_count(ptr: number, len: number, partId: number): number;
	mc_html_bodies(ptr: number, len: number, maxTotal: number): number;
	mc_build(ptr: number, len: number): number;
	mc_ical_bounds(ptr: number, len: number): number;
	mc_ical_expand(ptr: number, len: number): number;
}

let wasm: Exports | undefined;
function core(): Exports {
	wasm ??= initSync({ module: wasmModule }) as unknown as Exports;
	return wasm;
}

/**
 * A trap (out of memory, a panic) leaves the instance unusable; the next call starts a new one.
 * The generated glue caches its own instance, so it is reset too.
 */
export function guarded<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof WebAssembly.RuntimeError) {
			wasm = undefined;
			__mc_reset();
		}
		throw e;
	}
}

/** The live instance, for tests. */
export function instanceForTest(): object {
	return core();
}

export class MailcoreError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function call(input: Uint8Array, fn: (ptr: number, len: number) => number): Uint8Array {
	return guarded(() => {
		const w = core();
		// After a trap the instance is dropped (guarded), so nothing is freed in it; any other
		// exception (a RangeError copying out, say) leaves the instance live, so its buffers are
		// freed on the way out.
		const live = (e: unknown) => !(e instanceof WebAssembly.RuntimeError);
		const inPtr = w.mc_alloc(input.length);
		if (inPtr === 0) throw new MailcoreError("allocation failed");
		let outPtr: number;
		try {
			new Uint8Array(w.memory.buffer, inPtr, input.length).set(input);
			outPtr = fn(inPtr, input.length);
		} catch (e) {
			if (live(e)) w.mc_free(inPtr, input.length);
			throw e;
		}
		w.mc_free(inPtr, input.length);
		if (outPtr === 0) throw new MailcoreError("allocation failed");
		const view = new DataView(w.memory.buffer);
		const len = view.getUint32(outPtr, true);
		let status: number;
		let out: Uint8Array;
		try {
			status = view.getUint8(outPtr + 4);
			out = new Uint8Array(w.memory.buffer, outPtr + 5, len).slice();
		} catch (e) {
			if (live(e)) w.mc_free(outPtr, len + 5);
			throw e;
		}
		w.mc_free(outPtr, len + 5);
		if (status !== 0) throw new MailcoreError(decoder.decode(out));
		return out;
	});
}

export interface EmailAddress {
	name: string | null;
	email: string;
}

export interface ParsedPart {
	partId: number;
	parentId: number | null;
	type: string;
	charset: string | null;
	disposition: string | null;
	name: string | null;
	cid: string | null;
	language: string[] | null;
	location: string | null;
	size: number;
	headerStart: number;
	bodyStart: number;
	end: number;
	isMultipart: boolean;
}

export interface ParsedEmail {
	messageId: string[] | null;
	inReplyTo: string[] | null;
	references: string[] | null;
	subject: string | null;
	threadName: string | null;
	from: EmailAddress[] | null;
	to: EmailAddress[] | null;
	cc: EmailAddress[] | null;
	bcc: EmailAddress[] | null;
	replyTo: EmailAddress[] | null;
	sender: EmailAddress[] | null;
	sentAt: number | null;
	size: number;
	preview: string;
	hasAttachment: boolean;
	textBody: number[];
	htmlBody: number[];
	attachments: number[];
	parts: ParsedPart[];
	searchText: string;
	/**
	 * Top-level header fields in message order: the first 500 (mailcore MAX_HEADERS) and the first
	 * field of each essential name (mailcore ESSENTIAL: Authentication-Results, From, List-*...).
	 */
	headers: [string, string][];
	/** Top-level From fields in the whole header block, past the `headers` cap too. */
	fromCount: number;
	/** Mailboxes in the From field, whatever the budget kept of `from`. Absent before parse version 2. */
	fromAddresses?: number;
	/** `headers` doesn't hold every top-level field whole (a field left out, or a value clipped). */
	headersTruncated: boolean;
	/**
	 * The parse budget (MAX_PARSED_BYTES for a stored parse) cut an address or id list, `parts` or
	 * `headers`; parseEmail with `maxParsed` 0 gives the rest. Absent in parses stored before it
	 * existed.
	 */
	truncated?: boolean;
	/**
	 * Sending can rebuild the message without losing a body part, an address or the subject
	 * (mailcore parse.rs `rebuildable`). Absent in parses stored before it existed.
	 */
	rebuildable?: boolean;
	/**
	 * mailcore PARSE_VERSION. Absent in older parses, whose `headersTruncated` can be false for a
	 * clipped header value.
	 */
	parseVersion?: number;
}

/**
 * mailcore PARSE_VERSION: 2 marks clipped values and has `fromAddresses`; 3 refuses a located
 * multipart/related in `rebuildable`; 4 refuses a Content-Location base of an HTML body. Sending
 * trusts `rebuildable` only at this version.
 */
export const PARSE_VERSION = 4;

export interface BodyValue {
	value: string;
	isTruncated: boolean;
	isEncodingProblem: boolean;
}

export interface DraftAttachment {
	type: string;
	name?: string | null;
	cid?: string | null;
	inline?: boolean;
	/** Base64. */
	data: string;
}

export interface Draft {
	messageId: string;
	from: EmailAddress[];
	to?: EmailAddress[];
	cc?: EmailAddress[];
	bcc?: EmailAddress[];
	/** Write Bcc into the MIME (stored drafts only, never for sending). */
	includeBcc?: boolean;
	replyTo?: EmailAddress[];
	sender?: EmailAddress | null;
	subject?: string | null;
	/** Unix seconds. */
	sentAt: number;
	inReplyTo?: string[];
	references?: string[];
	textBody?: string | null;
	htmlBody?: string | null;
	attachments?: DraftAttachment[];
	headers?: [string, string][];
}

/** Search text is capped at this many bytes per message. */
export const SEARCH_TEXT_CAP = 64 * 1024;

/** Budget of a stored parse, search text aside (mailcore MAX_PARSED_BYTES). */
export const MAX_PARSED_BYTES = 256 * 1024;

/** The parse as JSON. `maxParsed` 0 is no budget: every list whole, up to mailcore's caps. */
export function parseEmailJson(
	raw: Uint8Array,
	maxText = SEARCH_TEXT_CAP,
	maxParsed = MAX_PARSED_BYTES,
): string {
	const w = core();
	return decoder.decode(call(raw, (p, l) => w.mc_parse(p, l, maxText, maxParsed)));
}

export function parseEmail(
	raw: Uint8Array,
	maxText = SEARCH_TEXT_CAP,
	maxParsed = MAX_PARSED_BYTES,
): ParsedEmail {
	return JSON.parse(parseEmailJson(raw, maxText, maxParsed));
}

/**
 * The parse sending reads: every part, address and id up to mailcore's caps, no budget and no
 * search text, and only the essential header fields (mailcore ESSENTIAL), so its size doesn't
 * grow with the header block. `headersTruncated` is true when the message has any other field.
 */
export function parseOutbound(raw: Uint8Array): ParsedEmail {
	const w = core();
	return JSON.parse(decoder.decode(call(raw, (p, l) => w.mc_parse_outbound(p, l))));
}

export function bodyValue(raw: Uint8Array, partId: number, maxBytes = 0): BodyValue {
	const w = core();
	return JSON.parse(decoder.decode(call(raw, (p, l) => w.mc_body_value(p, l, partId, maxBytes))));
}

/** Decoded text of the HTML body parts, `maxTotal` bytes across all of them; one parse. */
export function htmlBodies(raw: Uint8Array, maxTotal: number): string[] {
	const w = core();
	return JSON.parse(decoder.decode(call(raw, (p, l) => w.mc_html_bodies(p, l, maxTotal))));
}

export function partBytes(raw: Uint8Array, partId: number): Uint8Array {
	const w = core();
	return call(raw, (p, l) => w.mc_part_bytes(p, l, partId));
}

/**
 * How many part ids after `partId` name the parts of the message nested in it, at any depth: its
 * part k is part `partId + 1 + k` of `raw`. Throws MailcoreError when the part isn't a nested
 * message whose own parse numbers the same parts (mailcore parse.rs `nested_part_count`).
 */
export function nestedPartCount(raw: Uint8Array, partId: number): number {
	const w = core();
	return Number(decoder.decode(call(raw, (p, l) => w.mc_nested_part_count(p, l, partId))));
}

/**
 * A leaf part's own header and body bytes, as a view into `raw` (no copy), or null when the part
 * must be read from the whole message (the root, a multipart or message part, or offsets that
 * don't fit). Decoding these bytes as a message gives the part as its part 0.
 */
function leafBytes(
	raw: Uint8Array,
	parsed: Pick<ParsedEmail, "parts">,
	partId: number,
): Uint8Array | null {
	const p = parsed.parts.find((x) => x.partId === partId);
	if (!p || partId === 0 || p.isMultipart) return null;
	const type = p.type.toLowerCase();
	if (type.startsWith("multipart/") || type.startsWith("message/")) return null;
	if (!(p.headerStart < p.bodyStart && p.bodyStart <= p.end && p.end <= raw.length)) return null;
	return raw.subarray(p.headerStart, p.end);
}

/**
 * Decoded bytes of several parts of one message, by part id. `parsed` is the message's parse: a
 * leaf part is decoded from its own bytes, so the message isn't parsed again per part and only
 * the part's bytes are copied into the module. Throws MailcoreError for an id the message
 * doesn't have.
 */
export function partsBytes(
	raw: Uint8Array,
	parsed: Pick<ParsedEmail, "parts">,
	partIds: number[],
): Map<number, Uint8Array> {
	const out = new Map<number, Uint8Array>();
	for (const id of partIds) {
		if (out.has(id)) continue;
		const leaf = leafBytes(raw, parsed, id);
		out.set(id, leaf ? partBytes(leaf, 0) : partBytes(raw, id));
	}
	return out;
}

/** bodyValue() of a part of a parsed message, decoded from the part's own bytes (partsBytes). */
export function partBodyValue(
	raw: Uint8Array,
	parsed: Pick<ParsedEmail, "parts">,
	partId: number,
	maxBytes = 0,
): BodyValue {
	const leaf = leafBytes(raw, parsed, partId);
	return leaf ? bodyValue(leaf, 0, maxBytes) : bodyValue(raw, partId, maxBytes);
}

export function buildEmail(draft: Draft): Uint8Array {
	const w = core();
	return call(encoder.encode(JSON.stringify(draft)), (p, l) => w.mc_build(p, l));
}

/** Exact bounds in Unix ms. `end` is null for a series without an end. */
export interface ICalBounds {
	start: number | null;
	end: number | null;
}

export function icalBounds(ics: string): ICalBounds {
	const w = core();
	const b = JSON.parse(decoder.decode(call(encoder.encode(ics), (p, l) => w.mc_ical_bounds(p, l))));
	return {
		start: b.start === null ? null : b.start * 1000,
		end: b.end === null ? null : b.end * 1000,
	};
}

export interface ICalInstance {
	/** Unix ms. */
	start: number;
	end: number;
	/** RECURRENCE-ID in Unix ms, for an instance of a series. */
	rid: number | null;
}

/**
 * Instances overlapping `[start, end)` in Unix ms (RFC 4791 section 9.9). With `expand`, also the
 * iCalendar text with one component per instance in UTC (CALDAV:expand, section 9.6.5).
 * `complete` is false when the per-object instance limit ended expansion inside the range.
 */
export function icalExpand(
	ics: string,
	start: number,
	end: number,
	expand = false,
): { instances: ICalInstance[]; ics: string | null; complete: boolean } {
	const w = core();
	const req = JSON.stringify({
		ics,
		start: Math.floor(start / 1000),
		end: Math.min(Math.ceil(end / 1000), Number.MAX_SAFE_INTEGER),
		expand,
	});
	const out = JSON.parse(
		decoder.decode(call(encoder.encode(req), (p, l) => w.mc_ical_expand(p, l))),
	);
	return {
		instances: out.instances.map((i: { start: number; end: number; rid: number | null }) => ({
			start: i.start * 1000,
			end: i.end * 1000,
			rid: i.rid === null ? null : i.rid * 1000,
		})),
		ics: out.ics,
		complete: out.complete,
	};
}

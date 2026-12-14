// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../account/store";
import { rawHeaders } from "../jmap/mail";
import { MailcoreError } from "../mailcore";
import { sha256Hex } from "../util/ids";
import { type Item, importRaw, labelName, MAX_RAW, priorItem, saveItem } from "./items";

const SYSTEM = new Map([
	["inbox", "INBOX"],
	["draft", "DRAFT"],
	["drafts", "DRAFT"],
	["sent", "SENT"],
	["trash", "TRASH"],
	["spam", "SPAM"],
	["unread", "UNREAD"],
	["starred", "STARRED"],
	["important", "IMPORTANT"],
]);
export function takeoutLabels(value: string) {
	const names = new Set<string>();
	let word = "",
		quote = false;
	const push = () => {
		if (word.trim()) names.add(word.trim());
		word = "";
	};
	for (let i = 0; i < value.length; i++) {
		const c = value[i];
		if (c === '"') {
			if (quote && value[i + 1] === '"') {
				word += '"';
				i++;
			} else quote = !quote;
		} else if (c === "," && !quote) push();
		else word += c;
	}
	push();
	return [...names];
}

/** Remove one mboxrd escape from body lines matching /^>+From /. Preserve all other bytes. */
export function unescapeMbox(raw: Uint8Array): Uint8Array {
	let body = false;
	let line = 0;
	let copyFrom = 0;
	let written = 0;
	let out: Uint8Array | undefined;
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] !== 10) continue;
		if (!body) body = i === line || (i === line + 1 && raw[line] === 13);
		line = i + 1;
		if (!body || raw[line] !== 62) continue;
		let p = line + 1;
		while (raw[p] === 62) p++;
		if (
			raw[p] !== 70 ||
			raw[p + 1] !== 114 ||
			raw[p + 2] !== 111 ||
			raw[p + 3] !== 109 ||
			raw[p + 4] !== 32
		)
			continue;
		out ??= new Uint8Array(raw.length);
		out.set(raw.subarray(copyFrom, line), written);
		written += line - copyFrom;
		copyFrom = line + 1;
	}
	if (!out) return raw;
	out.set(raw.subarray(copyFrom), written);
	return out.subarray(0, written + raw.length - copyFrom);
}

/** Keep the archive digest as the resume key, even if the MIME bytes need unescaping. */
export async function takeout(store: Store, bucket: R2Bucket, raw: Uint8Array) {
	if (!raw.length || raw.length > MAX_RAW) throw new Error("size");
	const source = "takeout",
		remoteId = await sha256Hex(raw);
	const old = priorItem(store, source, remoteId);
	if (old) return { remoteId, status: old.status, duplicate: true };
	const item: Item = { source, remoteId, inventory: 0, labels: [] };
	const unreadable = () => {
		const status = store.tx(() => saveItem(store, item, "unreadable", null, null, raw.length));
		return { remoteId, status, duplicate: false };
	};
	const headers = rawHeaders(raw);
	if (!headers?.some(([name]) => /^(from|date|subject|message-id|to)$/i.test(name)))
		return unreadable();
	const names = headers.flatMap(([name, value]) =>
		name.toLowerCase() === "x-gmail-labels"
			? takeoutLabels(value.replace(/\r?\n[ \t]+/g, " "))
			: [],
	);
	if (names.length > 100 || names.some((name) => name.length > 512)) return unreadable();
	store.tx(() => {
		for (const name of names) {
			if (/^category |^opened$|^archived$|^all mail$/i.test(name)) continue;
			const label = SYSTEM.get(name.toLowerCase());
			if (label) item.labels.push(label);
			else {
				const id = `user:${name}`;
				labelName(store, source, id, name);
				item.labels.push(id);
			}
		}
	});
	try {
		const status = await importRaw(store, bucket, item, unescapeMbox(raw), null);
		return { remoteId, status, duplicate: false };
	} catch (error) {
		if (!(error instanceof MailcoreError) || error.message === "allocation failed") throw error;
		return unreadable();
	}
}

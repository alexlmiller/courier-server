// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../account/store";
import { rawHeaders } from "../jmap/mail";
import { sha256Hex } from "../util/ids";
import { type Item, importRaw, labelName, MAX_RAW, priorItem } from "./items";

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

/** One message per RPC. The browser streams the envelope and retains the archive. */
export async function takeout(store: Store, bucket: R2Bucket, raw: Uint8Array) {
	if (!raw.length || raw.length > MAX_RAW) throw new Error("size");
	const headers = rawHeaders(raw);
	if (!headers?.some(([name]) => /^(from|date|subject|message-id|to)$/i.test(name)))
		throw new Error("invalid-message");
	const source = "takeout",
		remoteId = await sha256Hex(raw);
	const old = priorItem(store, source, remoteId);
	if (old) return { remoteId, status: old.status, duplicate: true };
	const names = headers.flatMap(([name, value]) =>
		name.toLowerCase() === "x-gmail-labels"
			? takeoutLabels(value.replace(/\r?\n[ \t]+/g, " "))
			: [],
	);
	if (names.length > 100 || names.some((name) => name.length > 512))
		throw new Error("invalid-labels");
	const item: Item = { source, remoteId, inventory: 0, labels: [] };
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
	const status = await importRaw(store, bucket, item, raw, null);
	return { remoteId, status, duplicate: false };
}

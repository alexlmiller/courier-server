// SPDX-License-Identifier: AGPL-3.0-only
import { writeBlob } from "../account/blobs";
import type { Store } from "../account/store";
import { insertEmail, mailboxByRole, orphanBlob } from "../jmap/mail";
import { type ParsedEmail, parseEmail } from "../mailcore";
import { newId } from "../util/ids";

export const MAX_RAW = 12 * 1024 * 1024;
export type Item = { source: string; remoteId: string; labels: string[]; inventory: number };
type Prior = { email_id: string | null; projection: string | null; status: string; size: number };
type Projection = { mailboxes: string[]; keywords: string[] };
type Label = { name: string; mailbox_id: string | null };
const ROLES = new Map([
	["INBOX", "inbox"],
	["DRAFT", "drafts"],
	["SENT", "sent"],
	["TRASH", "trash"],
	["SPAM", "junk"],
]);

export function labelName(store: Store, source: string, id: string, name: string) {
	const prior = store.one<Label>(
		"SELECT name,mailbox_id FROM gmail_label WHERE source=? AND label=?",
		source,
		id,
	);
	if (prior?.name === name) return;
	// A locally renamed mailbox belongs to the member.
	if (
		prior?.mailbox_id &&
		prior.name !== name &&
		store.one("SELECT 1 FROM mailbox WHERE id=? AND name=?", prior.mailbox_id, prior.name)
	) {
		const next = availableName(store, name, prior.mailbox_id);
		store.run("UPDATE mailbox SET name=? WHERE id=?", next, prior.mailbox_id);
		store.change("Mailbox", prior.mailbox_id, "u");
		name = next;
	}
	store.run(
		`INSERT INTO gmail_label(source,label,name) VALUES(?,?,?)
 ON CONFLICT(source,label) DO UPDATE SET name=excluded.name`,
		source,
		id,
		name,
	);
}
function availableName(store: Store, name: string, id: string) {
	const friendly = Array.from(name.replace(/[\p{Cc}/]/gu, " ").trim() || "Gmail label")
		.slice(0, 50)
		.join("");
	return store.one(
		"SELECT 1 FROM mailbox WHERE parent_id IS NULL AND name=? COLLATE NOCASE AND id!=?",
		friendly,
		id,
	)
		? `${friendly} (${id.slice(1, 10)})`
		: friendly;
}
function folder(store: Store, source: string, label: string) {
	const row = store.one<Label>(
		"SELECT name,mailbox_id FROM gmail_label WHERE source=? AND label=?",
		source,
		label,
	);
	if (!row) return null;
	// Never recreate a mailbox deliberately removed by a member.
	if (row.mailbox_id)
		return store.one("SELECT 1 FROM mailbox WHERE id=?", row.mailbox_id) ? row.mailbox_id : null;
	const id = newId("m");
	const name = availableName(store, row.name, id);
	store.run("INSERT INTO mailbox(id,name) VALUES(?,?)", id, name);
	store.change("Mailbox", id, "c");
	store.run(
		"UPDATE gmail_label SET mailbox_id=?,name=? WHERE source=? AND label=?",
		id,
		name,
		source,
		label,
	);
	return id;
}

function project(store: Store, item: Item): Projection {
	const labels = new Set(item.labels);
	const mails = new Set<string>();
	const keywords: string[] = [];
	for (const [label, role] of ROLES) {
		const id = labels.has(label) && mailboxByRole(store, role);
		if (id) mails.add(id);
	}
	if (!mails.size) {
		const archive = mailboxByRole(store, "archive") ?? mailboxByRole(store, "inbox");
		if (!archive) throw new Error("missing-mailbox");
		mails.add(archive);
	}
	for (const label of labels) {
		const id = folder(store, item.source, label);
		if (id) mails.add(id);
	}
	if (!labels.has("UNREAD")) keywords.push("$seen");
	if (labels.has("STARRED")) keywords.push("$flagged");
	if (labels.has("IMPORTANT")) keywords.push("$important");
	if (labels.has("DRAFT")) keywords.push("$draft");
	if (labels.has("SPAM")) keywords.push("$junk");
	return { mailboxes: [...mails].sort(), keywords: keywords.sort() };
}

export function priorItem(store: Store, source: string, id: string) {
	return store.one<Prior>(
		"SELECT email_id,projection,status,size FROM gmail_item WHERE source=? AND remote_id=?",
		source,
		id,
	);
}
export function saveItem(
	store: Store,
	item: Item,
	status: string,
	emailId: string | null,
	projection: string | null,
	size: number,
) {
	store.run(
		`INSERT INTO gmail_item (source,remote_id,email_id,labels,projection,status,inventory,size)
 VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source,remote_id) DO UPDATE SET
 email_id=excluded.email_id,labels=excluded.labels,projection=excluded.projection,status=excluded.status,inventory=excluded.inventory,size=excluded.size`,
		item.source,
		item.remoteId,
		emailId,
		JSON.stringify(item.labels),
		projection,
		status,
		item.inventory,
		size,
	);
	return status;
}

export function updateItem(store: Store, item: Item, old: Prior) {
	const id = old.email_id;
	const save = (status: string, p = old.projection) =>
		saveItem(store, item, status, id, p, old.size);
	if (!id) return save(old.status);
	if (!store.one("SELECT 1 FROM email WHERE id=?", id)) return save("deleted-locally", null);
	if (!old.projection) return save("linked");
	const last: Projection = JSON.parse(old.projection);
	const boxes = store
		.all<{ m: string }>("SELECT mailbox_id AS m FROM email_mailbox WHERE email_id=? ORDER BY m", id)
		.map((r) => r.m);
	const keys = store
		.all<{ k: string }>("SELECT keyword AS k FROM email_keyword WHERE email_id=? ORDER BY k", id)
		.map((r) => r.k);
	const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
	const next = project(store, item);
	// Preserve local folder edits and each locally changed flag independently.
	const mailboxes = same(last.mailboxes, boxes) ? next.mailboxes : boxes;
	const keywords = new Set(keys);
	for (const flag of new Set([...last.keywords, ...next.keywords])) {
		if (last.keywords.includes(flag) !== keywords.has(flag)) continue;
		if (next.keywords.includes(flag)) keywords.add(flag);
		else keywords.delete(flag);
	}
	const merged = [...keywords].sort();
	// Applying provider metadata is not a user move into the inbox. Skip
	// updateEmail's triage scheduling and contextual processing opt-in.
	if (!same(mailboxes, boxes) || !same(merged, keys)) {
		for (const box of boxes)
			if (!mailboxes.includes(box))
				store.run("DELETE FROM email_mailbox WHERE email_id=? AND mailbox_id=?", id, box);
		for (const box of mailboxes)
			if (!boxes.includes(box))
				store.run("INSERT INTO email_mailbox(email_id,mailbox_id) VALUES(?,?)", id, box);
		for (const flag of keys)
			if (!keywords.has(flag))
				store.run("DELETE FROM email_keyword WHERE email_id=? AND keyword=?", id, flag);
		for (const flag of merged)
			if (!keys.includes(flag))
				store.run("INSERT INTO email_keyword(email_id,keyword) VALUES(?,?)", id, flag);
		store.change("Email", id, "u");
		for (const box of new Set([...boxes, ...mailboxes])) store.change("Mailbox", box, "u");
	}
	const edited = !same(mailboxes, next.mailboxes) || !same(merged, next.keywords);
	return save(
		old.status === "review" ? "review" : edited ? "local-edits" : "imported",
		JSON.stringify(next),
	);
}

function insert(store: Store, item: Item, parsed: ParsedEmail, blobId: string, date: number) {
	const previous = priorItem(store, item.source, item.remoteId);
	if (previous?.email_id) return updateItem(store, item, previous);
	const exact =
		store.one<{ id: string }>("SELECT id FROM email WHERE blob_id=? LIMIT 1", blobId) ??
		store.one<{ id: string }>(
			"SELECT e.id FROM receipt r JOIN email e ON e.receipt_id=r.id WHERE r.sha256=? LIMIT 1",
			blobId.slice(1),
		);
	if (exact) {
		orphanBlob(store, blobId);
		return saveItem(store, item, "linked", exact.id, null, parsed.size);
	}
	const msg = parsed.messageId?.[0];
	const ambiguous = msg && store.one("SELECT 1 FROM email WHERE message_id=? LIMIT 1", msg);
	const projection = project(store, item);
	const id = insertEmail(store, {
		blobId,
		receiptId: null,
		parsed,
		receivedAt: date,
		mailboxIds: projection.mailboxes,
		keywords: projection.keywords,
		importedBy: "google",
		contextualImport: false,
	});
	return saveItem(
		store,
		item,
		ambiguous ? "review" : "imported",
		id,
		JSON.stringify(projection),
		parsed.size,
	);
}

export async function importRaw(
	store: Store,
	bucket: R2Bucket,
	item: Item,
	raw: Uint8Array,
	receivedAt: number | null,
	active: () => boolean = () => true,
) {
	if (!raw.length || raw.length > MAX_RAW) throw new Error("size");
	const parsed = parseEmail(raw);
	const date = receivedAt ?? (parsed.sentAt !== null ? parsed.sentAt * 1000 : Date.now());
	const blob = await writeBlob(bucket, raw);
	try {
		return store.tx(() => {
			if (!active()) {
				orphanBlob(store, blob);
				return "stale";
			}
			return insert(store, item, parsed, blob, date);
		});
	} catch (e) {
		orphanBlob(store, blob);
		throw e;
	}
}

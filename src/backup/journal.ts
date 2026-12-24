// SPDX-License-Identifier: AGPL-3.0-only
// Statement journal. Every write a Store makes to a
// checkpointed table is appended to `journal` in the same transaction. Shipping moves batches to
// R2 as `journal/<epoch>/<from>-<to>.jsonl`; replay re-executes them in order on top of a
// checkpoint. Replay is exact because statements carry bound values (ids, times), never SQL-side
// randomness or clocks.
import { GOOGLE_JOURNALED } from "../google/schema";
import { base64, sha256Hex } from "../util/ids";
import { belowCutover, type HmacSince, sign, verify } from "./sign";

type SqlValue = ArrayBuffer | string | number | null;
type Encoded = string | number | null | { $b: string };

/** Tables whose writes are journaled and replayed. A test checks it against the live schema. */
export const JOURNALED = new Set([
	...GOOGLE_JOURNALED,
	"household_activity",
	"shared_email_state",
	"shared_note",
	"shared_mention",
	"agent_key",
	"cal_account",
	"cal_sync_copy",
	"cal_sync_rule",
	"changes",
	"contact_email",
	"correspondent",
	"dav_collection",
	"dav_gone",
	"dav_object",
	"email",
	"email_keyword",
	"email_mailbox",
	"event_alert",
	"feed_fetch",
	"google_cal_item",
	"google_cal_conflict",
	"route_delivery",
	"google_cal_sync",
	"idempotency",
	"identity",
	"itip_hold",
	"itip_message",
	"itip_revision",
	"job",
	"mailbox",
	"meta",
	"outbox",
	"receipt",
	"recipient_status",
	"revoked_grant",
	"send_attempt",
	"smtp_server",
	"spam_correction",
	"spam_token",
	"thread",
	"thread_key",
	"tombstone",
	"order_evidence",
	"order_tracking",
	"triage",
	"triage_correction",
	"triage_review",
	"triage_model",
	"triage_sender",
	"triage_shadow",
	"triage_signal",
	"triage_split_model",
	"upload",
	"vacation_sent",
	"x_audit",
	"x_audit_object",
	"x_object",
	"x_thread_note",
]);
/**
 * Bookkeeping, derived and FTS tables, and credentials a restore must not bring back (passkeys:
 * a deleted one would return; the owner adds them again on the admin page): written but never
 * journaled, and never in a checkpoint.
 */
export const UNJOURNALED = new Set([
	"journal",
	"passkey",
	"webauthn_challenge",
	"backup_state",
	"gmail_secret",
	"cal_account_token",
	"cal_sync_log",
	"smtp_server_secret",
	"gc_candidate",
	"retention_listing",
	"mailbox_thread",
	"triage_ai_budget",
	"triage_train_state",
	"email_embedding",
	"device_access_token",
	"agent_seen",
	"_schema",
	"email_fts",
]);
// A bare table name, not followed by a qualifier dot or a comment (SQLite allows `main . t`).
const WRITE =
	/^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(\w+)(?!\s*(?:\.|\/\*|--))(?=\s|\(|;|$)/i;
const WRITE_VERB = /^\s*(?:INSERT|REPLACE|UPDATE|DELETE|WITH)\b/i;

export class UnattributedWrite extends Error {}

/** Leading whitespace and comments, which SQLite skips before the verb. */
const LEADING = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

function target(query: string): string | null {
	const m = WRITE.exec(query.replace(LEADING, ""));
	return m ? (m[1] as string).toLowerCase() : null;
}

/**
 * True when `query` writes a journaled table. Throws `UnattributedWrite` for a write whose target
 * isn't a bare name of a known table, so no write can skip the journal and a new table can't be
 * forgotten.
 */
export function journaledTable(query: string): boolean {
	const t = target(query);
	if (t === null) {
		if (WRITE_VERB.test(query.replace(LEADING, "")))
			throw new UnattributedWrite(`unattributed write: ${query.slice(0, 80)}`);
		return false;
	}
	if (JOURNALED.has(t)) return true;
	if (UNJOURNALED.has(t) || t.startsWith("email_fts")) return false;
	throw new UnattributedWrite(`write to unlisted table ${t}`);
}

/**
 * True when a statement read back from R2 is one the journal could have recorded: a single write
 * to an allowlisted table. Replay runs only those.
 */
export function replayable(stmt: string): boolean {
	const t = target(stmt);
	return t !== null && JOURNALED.has(t) && !stmt.replace(/;\s*$/, "").includes(";");
}

export function encodeArg(v: SqlValue): Encoded {
	return v instanceof ArrayBuffer ? { $b: base64(new Uint8Array(v)) } : v;
}

export function decodeArg(v: Encoded): SqlValue {
	if (v && typeof v === "object") {
		const bin = atob(v.$b);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out.buffer;
	}
	return v;
}

/**
 * Tables that older journals and checkpoints hold but this schema no longer backs up: replay and
 * checkpoint loads skip them.
 */
export const NO_LONGER_JOURNALED = new Set(["passkey", "webauthn_challenge"]);

/**
 * The FTS index isn't journaled; replay skips any statement that touches it, and writes to a
 * NO_LONGER_JOURNALED table.
 */
function skipOnReplay(stmt: string): boolean {
	if (typeof stmt !== "string") return false;
	if (/\bemail_fts\b/i.test(stmt)) return true;
	const t = target(stmt);
	return t !== null && NO_LONGER_JOURNALED.has(t);
}

const BATCH_ROWS = 2000;
const BATCH_BYTES = 8 * 1024 * 1024;
/** Files one shipment uploads; the rest go in the next one, so jobs never wait behind a backlog. */
export const SHIP_FILES = 10;

export const pad = (n: number) => String(n).padStart(12, "0");

export function journalKey(epoch: string, from: number, to: number): string {
	return `journal/${epoch}/${pad(from)}-${pad(to)}.jsonl`;
}

export function getState(sql: SqlStorage, key: string): string | undefined {
	return sql
		.exec<{ value: string }>("SELECT value FROM backup_state WHERE key = ?", key)
		.toArray()[0]?.value;
}

export function setState(sql: SqlStorage, key: string, value: string | number | null): void {
	if (value === null) sql.exec("DELETE FROM backup_state WHERE key = ?", key);
	else
		sql.exec(
			"INSERT INTO backup_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			key,
			String(value),
		);
}

export function maxJournalId(sql: SqlStorage): number {
	return (
		sql
			.exec<{ s: number | null }>("SELECT seq AS s FROM sqlite_sequence WHERE name = 'journal'")
			.toArray()[0]?.s ?? 0
	);
}

/** A row ends a transaction. Rows from before boundaries were recorded count as their own. */
function ends(txEnd: number | null | undefined): boolean {
	return txEnd !== 0;
}

/**
 * Ships every journal row after the `shipped` watermark to R2, then deletes the shipped rows.
 * Returns the new watermark. A file always ends on a transaction boundary, so a failed upload
 * never leaves part of a transaction in R2. Rows written while a batch uploads go in the next
 * batch.
 */
export async function shipJournal(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	epoch: string,
	hmacKey?: string,
): Promise<{ shipped: number; files: number; more: boolean }> {
	const sql = storage.sql;
	let shipped = Number(getState(sql, "shipped") ?? 0);
	let files = 0;
	for (;;) {
		if (files >= SHIP_FILES) {
			const more = sql.exec("SELECT 1 FROM journal WHERE id > ? LIMIT 1", shipped).toArray();
			return { shipped, files, more: more.length > 0 };
		}
		let body = "";
		let to = shipped;
		let first: number | null = null;
		// Read until the batch is full and at a boundary. One transaction is never split, even when
		// it is larger than a batch.
		let cursor = shipped;
		let pending = "";
		for (let full = false; !full; ) {
			const rows = sql
				.exec<{
					id: number;
					stmt: string;
					args: string;
					tx_end: number | null;
				}>(
					"SELECT id, stmt, args, tx_end FROM journal WHERE id > ? ORDER BY id LIMIT ?",
					cursor,
					BATCH_ROWS,
				)
				.toArray();
			if (!rows.length) break;
			first ??= (rows[0] as { id: number }).id;
			for (const r of rows) {
				cursor = r.id;
				pending += `${JSON.stringify([r.id, r.stmt, JSON.parse(r.args), ends(r.tx_end) ? 1 : 0])}\n`;
				if (!ends(r.tx_end)) continue;
				body += pending;
				pending = "";
				to = r.id;
				if (body.length >= BATCH_BYTES || r.id - shipped >= BATCH_ROWS) {
					full = true;
					break;
				}
			}
		}
		// Rows after the last boundary belong to no committed transaction yet; never ship them.
		if (!body) break;
		const bytes = new TextEncoder().encode(body);
		const from = first as number;
		if (from !== shipped + 1)
			throw new Error(`journal gap: expected ${shipped + 1}, found ${from}`);
		const key = journalKey(epoch, from, to);
		await bucket.put(key, bytes, {
			customMetadata: {
				sha256: await sha256Hex(bytes),
				...(await sign(hmacKey, key, bytes)),
			},
		});
		// Together, or a crash between them would leave a gap the next batch can't explain.
		storage.transactionSync(() => {
			sql.exec("DELETE FROM journal WHERE id <= ?", to);
			setState(sql, "shipped", to);
		});
		shipped = to;
		files++;
	}
	return { shipped, files, more: false };
}

/**
 * Lists journal files of an epoch in order, as `{key, from, to, uploaded}`. With `after`, starts
 * at the first file whose `from` is above it, instead of listing the whole epoch.
 */
export async function listJournal(
	bucket: R2Bucket,
	epoch: string,
	after = 0,
): Promise<{ key: string; from: number; to: number; uploaded: Date }[]> {
	const out: { key: string; from: number; to: number; uploaded: Date }[] = [];
	const prefix = `journal/${epoch}/`;
	let cursor: string | undefined;
	do {
		// R2 takes a cursor or startAfter, not both.
		const page = await bucket.list({
			prefix,
			...(cursor ? { cursor } : after > 0 ? { startAfter: `${prefix}${pad(after)}` } : {}),
		});
		for (const o of page.objects) {
			const m = /\/(\d{12})-(\d{12})\.jsonl$/.exec(o.key);
			if (m)
				out.push({
					key: o.key,
					from: Number(m[1]),
					to: Number(m[2]),
					uploaded: o.uploaded,
				});
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out.sort((a, b) => a.from - b.from);
}

/**
 * Replays journal files after `applied` (up to `upTo`) into `sql`. Verifies each file's checksum
 * (and HMAC when `hmacKey` is set) and that ids are contiguous. Each source transaction commits
 * whole, with the `applied` watermark and `resume_from` (the first id of the file holding the
 * next statement); a transaction that would cross `upTo` or the end of the journal is not
 * applied, so the watermark is always at a transaction boundary. Returns the last applied id, the
 * upload time of the last file used, and whether replay stopped inside a file.
 */
export async function applyJournal(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	epoch: string,
	applied: number,
	upTo = Number.MAX_SAFE_INTEGER,
	hmacKey?: string,
): Promise<{ applied: number; lastUploaded: Date | null; midFile: boolean }> {
	let lastUploaded: Date | null = null;
	// Statements of a transaction not yet complete, carried across files.
	let group: [number, string, Encoded[], number?][] = [];
	// Where the last replay here stopped: `<epoch>:<first id of the file to read next>`.
	const saved = /^(.+):(\d+)$/.exec(getState(storage.sql, "resume_from") ?? "");
	let resume = saved && saved[1] === epoch ? Number(saved[2]) : 0;
	if (resume > applied + 1) resume = 0;
	let files: Awaited<ReturnType<typeof listJournal>>;
	if (resume > 0) {
		// Known position: list from the file holding the next statement, even mid-file.
		files = await listJournal(bucket, epoch, resume - 1);
	} else {
		// Unknown (a checkpoint just loaded): files usually start right after `applied`. If none
		// does, `applied` may be inside a file, so list the whole epoch to find it.
		files = await listJournal(bucket, epoch, applied);
		if (applied > 0 && (!files.length || (files[0] as { from: number }).from > applied + 1))
			files = await listJournal(bucket, epoch);
	}
	let midFile = resume > 0 && resume <= applied;
	const memo: { since?: Promise<HmacSince | null> } = {};
	for (const f of files) {
		if (f.to <= applied) continue;
		if (applied >= upTo) break;
		const next = (group.at(-1)?.[0] ?? applied) + 1;
		if (f.from > next) throw new Error(`journal gap before ${next}: next is ${f.key}`);
		const obj = await bucket.get(f.key);
		if (!obj) throw new Error(`${f.key} vanished`);
		const bytes = new Uint8Array(await obj.arrayBuffer());
		if ((await sha256Hex(bytes)) !== obj.customMetadata?.sha256)
			throw new Error(`${f.key} checksum mismatch`);
		await verify(
			hmacKey,
			f.key,
			bytes,
			obj.customMetadata,
			belowCutover(bucket, hmacKey, epoch, f.to, memo),
		);
		const lines = new TextDecoder()
			.decode(bytes)
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as [number, string, Encoded[], number?]);
		for (const line of lines) {
			const [id] = line;
			if (id <= applied || id <= (group.at(-1)?.[0] ?? 0)) continue;
			if (id !== (group.at(-1)?.[0] ?? applied) + 1)
				throw new Error(`journal gap at ${id} in ${f.key}`);
			group.push(line);
			if (line[3] === 0) continue;
			if (id > upTo) {
				group = [];
				return { applied, lastUploaded, midFile };
			}
			const tx = group;
			group = [];
			storage.transactionSync(() => {
				// Consume the cursor: an unread RETURNING row keeps the statement open.
				for (const [txId, stmt, args] of tx) {
					if (skipOnReplay(stmt)) continue;
					if (typeof stmt !== "string" || !replayable(stmt) || !Array.isArray(args))
						throw new Error(`journal ${txId} in ${f.key} is not a journaled write`);
					storage.sql.exec(stmt, ...args.map(decodeArg)).toArray();
				}
				applied = id;
				midFile = id < f.to;
				setState(storage.sql, "applied", applied);
				setState(storage.sql, "resume_from", `${epoch}:${midFile ? f.from : id + 1}`);
			});
		}
		lastUploaded = f.uploaded;
	}
	return { applied, lastUploaded, midFile };
}

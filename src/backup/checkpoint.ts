// SPDX-License-Identifier: AGPL-3.0-only
// Checkpoints: every checkpointed table as JSON lines under `ckpt/<epoch>/<journalId>/`,
// plus `manifest.<token>.json` with checksums and row counts, written last. Every key of one write
// carries its generation token, so writing a checkpoint again at the same journal id never
// overwrites (and a delete of an older write never removes) any object of another write. A
// checkpoint written by an older release has `manifest.json`. A checkpoint is consistent only if nothing
// writes while it is read: the live object reads it synchronously (small databases only), the
// replica and a quarantined restore read it while no other writer exists.
import { sha256Hex } from "../util/ids";
import { decodeArg, encodeArg, NO_LONGER_JOURNALED, pad } from "./journal";
import { Sha256 } from "./sha256";
import { belowCutover, type HmacSince, sign, verify } from "./sign";

type SqlValue = ArrayBuffer | string | number | null;
type Encoded = ReturnType<typeof encodeArg>;

export interface Manifest {
	format: 1;
	accountId: string;
	epoch: string;
	schemaVersion: number;
	/** Every journal id up to this one is in the checkpoint. Replay starts after it. */
	journalId: number;
	createdAt: string;
	files: { key: string; table: string; rows: number; sha256: string }[];
}

/**
 * Tables a checkpoint leaves out: every UNJOURNALED table (a test checks that the rest is exactly
 * JOURNALED). FTS shadow tables can't be written back; the index is rebuilt.
 */
const SKIP =
	/^(sqlite_|_cf_|_ckv_|_schema$|journal$|backup_state$|gc_candidate$|retention_listing$|email_fts|mailbox_thread$|triage_train_state$|triage_ai_budget$|email_embedding$|device_access_token$|agent_seen$|passkey$|webauthn_challenge$|gmail_secret$|cal_account_token$|cal_sync_log$|smtp_server_secret$)/;
const PAGE_ROWS = 5000;
/** A page ends after this many bytes of JSON, so one page never holds much more in memory. */
const PAGE_BYTES = 4 * 1024 * 1024;

export interface TableInfo {
	name: string;
	rowid: boolean;
}

export function checkpointTables(sql: SqlStorage): TableInfo[] {
	return sql
		.exec<{ name: string; sql: string }>(
			"SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name",
		)
		.toArray()
		.filter((t) => !SKIP.test(t.name))
		.map((t) => ({ name: t.name, rowid: !/WITHOUT\s+ROWID/i.test(t.sql) }));
}

/** Column names of a table, in order. */
function columnsOf(sql: SqlStorage, table: string): { name: string; pk: number }[] {
	return sql
		.exec<{ name: string; pk: number }>("SELECT name, pk FROM pragma_table_info(?)", table)
		.toArray();
}

/**
 * Walks a table in key order a page at a time: by rowid, or by primary key for a WITHOUT ROWID
 * table (sqlite_sequence has neither and is small). Each page holds at most PAGE_ROWS rows and
 * stops soon after PAGE_BYTES, and rowid tables keep their rowid (the FTS index keys on it).
 */
function* tablePages(sql: SqlStorage, t: TableInfo): Generator<{ text: string; rows: number }> {
	const cols = columnsOf(sql, t.name);
	const key = t.rowid
		? ["rowid"]
		: cols
				.filter((c) => c.pk > 0)
				.sort((a, b) => a.pk - b.pk)
				.map((c) => `"${c.name}"`);
	const order = key.length ? key : cols.map((_, i) => String(i + 1));
	const select = `SELECT ${t.rowid ? "rowid AS _rowid_, " : ""}* FROM "${t.name}"`;
	const keyAt = t.rowid ? [0] : key.map((k) => cols.findIndex((c) => `"${c.name}"` === k));
	let after: SqlValue[] | null = null;
	let offset = 0;
	for (;;) {
		const where =
			after && key.length ? ` WHERE (${key.join(", ")}) > (${key.map(() => "?").join(", ")})` : "";
		const tail = key.length ? " LIMIT ?" : " LIMIT ? OFFSET ?";
		const args: SqlValue[] = [...(where ? (after as SqlValue[]) : []), PAGE_ROWS];
		if (!key.length) args.push(offset);
		const cursor = sql.exec(`${select}${where} ORDER BY ${order.join(", ")}${tail}`, ...args);
		let text = "";
		let rows = 0;
		let last: SqlValue[] | null = null;
		for (const raw of cursor.raw()) {
			const row = raw as SqlValue[];
			text += `${JSON.stringify(row.map(encodeArg))}\n`;
			rows++;
			last = row;
			if (text.length >= PAGE_BYTES) break;
		}
		if (!rows) return;
		yield { text: `${JSON.stringify(cursor.columnNames)}\n${text}`, rows };
		if (rows < PAGE_ROWS && text.length < PAGE_BYTES) return;
		after = keyAt.map((i) => (last as SqlValue[])[i] ?? null);
		offset += rows;
	}
}

type Page = { table: string; part: number; text: string; rows: number };

function* pages(sql: SqlStorage): Generator<Page> {
	for (const t of [...checkpointTables(sql), { name: "sqlite_sequence", rowid: false }]) {
		let part = 0;
		for (const p of tablePages(sql, t)) yield { table: t.name, part: part++, ...p };
	}
}

export function checkpointPrefix(epoch: string, journalId: number): string {
	return `ckpt/${epoch}/${pad(journalId)}/`;
}

/** A token unique to one checkpoint write, in its page and manifest keys. */
function generation(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

async function putPage(
	bucket: R2Bucket,
	prefix: string,
	gen: string,
	p: Page,
	m: Manifest,
): Promise<void> {
	const key = `${prefix}${p.table}.${String(p.part).padStart(5, "0")}.${gen}.jsonl`;
	const bytes = new TextEncoder().encode(p.text);
	const sha256 = await sha256Hex(bytes);
	await bucket.put(key, bytes);
	m.files.push({ key, table: p.table, rows: p.rows, sha256 });
}

/** Manifest key of one checkpoint write. */
export const manifestKey = (prefix: string, gen: string) => `${prefix}manifest.${gen}.json`;

/** Manifest key an older release wrote, one per checkpoint id; still read. */
const LEGACY_MANIFEST = "manifest.json";

/**
 * What a key under `ckpt/` is: its epoch, checkpoint id, whether it is a manifest, and the
 * generation token its name carries (null for `manifest.json` and pages without one).
 */
export function checkpointFile(
	key: string,
): { epoch: string; id: number; manifest: boolean; gen: string | null } | null {
	const m = /^ckpt\/([^/]+)\/(\d{12})\/([^/]+)$/.exec(key);
	if (!m) return null;
	const [, epoch, id, name] = m as unknown as [string, string, string, string];
	const at = { epoch, id: Number(id) };
	if (name === LEGACY_MANIFEST) return { ...at, manifest: true, gen: null };
	const mf = /^manifest\.([0-9a-z]+)\.json$/.exec(name);
	if (mf) return { ...at, manifest: true, gen: mf[1] as string };
	const page = /^[^./]+\.\d{5}\.([0-9a-z]+)\.jsonl$/.exec(name);
	return { ...at, manifest: false, gen: page ? (page[1] as string) : null };
}

async function putManifest(
	bucket: R2Bucket,
	prefix: string,
	gen: string,
	m: Manifest,
	hmacKey: string | undefined,
): Promise<Manifest> {
	const key = manifestKey(prefix, gen);
	const bytes = new TextEncoder().encode(JSON.stringify(m, null, 1));
	await bucket.put(key, bytes, {
		httpMetadata: { contentType: "application/json" },
		customMetadata: await sign(hmacKey, key, bytes),
	});
	return m;
}

/**
 * Writes a checkpoint, reading page by page between uploads. The caller guarantees that nothing
 * writes `sql` until this resolves.
 */
export async function writeCheckpoint(
	sql: SqlStorage,
	bucket: R2Bucket,
	info: Omit<Manifest, "format" | "files" | "createdAt">,
	hmacKey?: string,
): Promise<Manifest> {
	const prefix = checkpointPrefix(info.epoch, info.journalId);
	const gen = generation();
	const m: Manifest = {
		format: 1,
		...info,
		createdAt: new Date().toISOString(),
		files: [],
	};
	for (const p of pages(sql)) await putPage(bucket, prefix, gen, p, m);
	return putManifest(bucket, prefix, gen, m, hmacKey);
}

/** Reads the whole database synchronously, then uploads it: consistent while others write. */
export function snapshotCheckpoint(
	sql: SqlStorage,
	bucket: R2Bucket,
	info: Omit<Manifest, "format" | "files" | "createdAt">,
	hmacKey?: string,
): Promise<Manifest> {
	const all = [...pages(sql)];
	const prefix = checkpointPrefix(info.epoch, info.journalId);
	const gen = generation();
	const m: Manifest = {
		format: 1,
		...info,
		createdAt: new Date().toISOString(),
		files: [],
	};
	return (async () => {
		for (const p of all) await putPage(bucket, prefix, gen, p, m);
		return putManifest(bucket, prefix, gen, m, hmacKey);
	})();
}

/**
 * Publication order of two manifests at one checkpoint id, newest first: upload time, then key
 * (its generation token), so equal times order the same way in a restore and in retention.
 */
export function byPublication(
	a: { key: string; uploaded: Date },
	b: { key: string; uploaded: Date },
): number {
	return (
		b.uploaded.getTime() - a.uploaded.getTime() || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0)
	);
}

/**
 * Every checkpoint write of an epoch, optionally at or before a journal id, newest first: the
 * highest id first, and at one id the manifest published last first (byPublication). With
 * `hmacKey`, each manifest must carry a valid signature, or this throws.
 */
async function* checkpoints(
	bucket: R2Bucket,
	epoch: string,
	atOrBefore: number,
	hmacKey: string | undefined,
): AsyncGenerator<Manifest> {
	const ids: number[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({
			prefix: `ckpt/${epoch}/`,
			delimiter: "/",
			...(cursor ? { cursor } : {}),
		});
		for (const p of page.delimitedPrefixes) {
			const m = /\/(\d{12})\/$/.exec(p);
			if (m && Number(m[1]) <= atOrBefore) ids.push(Number(m[1]));
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const memo: { since?: Promise<HmacSince | null> } = {};
	for (const id of ids.sort((a, b) => b - a)) {
		const prefix = checkpointPrefix(epoch, id);
		const manifests: R2Object[] = [];
		let at: string | undefined;
		do {
			const page = await bucket.list({
				prefix: `${prefix}manifest.`,
				...(at ? { cursor: at } : {}),
			});
			manifests.push(...page.objects.filter((o) => checkpointFile(o.key)?.manifest));
			at = page.truncated ? page.cursor : undefined;
		} while (at);
		manifests.sort(byPublication);
		for (const o of manifests) {
			const obj = await bucket.get(o.key);
			if (!obj) continue;
			const key = obj.key;
			const bytes = new Uint8Array(await obj.arrayBuffer());
			await verify(
				hmacKey,
				key,
				bytes,
				obj.customMetadata,
				belowCutover(bucket, hmacKey, epoch, id, memo),
			);
			const m = JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
			if (m.epoch !== epoch || m.journalId !== id)
				throw new Error(`${key} names another checkpoint`);
			yield m;
		}
	}
}

/**
 * The newest checkpoint of an epoch, optionally at or before a journal id: at the highest id, the
 * manifest published last (a checkpoint written again at the same id). With `hmacKey`, its
 * manifest must carry a valid signature.
 */
export async function latestCheckpoint(
	bucket: R2Bucket,
	epoch: string,
	atOrBefore = Number.MAX_SAFE_INTEGER,
	hmacKey?: string,
): Promise<Manifest | null> {
	for await (const m of checkpoints(bucket, epoch, atOrBefore, hmacKey)) return m;
	return null;
}

export interface BackupEpochSummary {
	epoch: string;
	latestJournalId: number;
	lastBackupAt: string | null;
}

/**
 * Lists available backup epochs under `ckpt/` with their newest checkpoint journal ID and upload
 * timestamp, newest first. Used by the Recovery admin page so operators can pick a real epoch.
 */
export async function listBackupEpochs(bucket: R2Bucket): Promise<BackupEpochSummary[]> {
	const epochs: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({
			prefix: "ckpt/",
			delimiter: "/",
			...(cursor ? { cursor } : {}),
		});
		for (const p of page.delimitedPrefixes) {
			const m = /^ckpt\/([^/]+)\/$/.exec(p);
			if (m?.[1]) epochs.push(m[1]);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);

	const out: BackupEpochSummary[] = [];
	for (const epoch of epochs) {
		let latestId = -1;
		let idCursor: string | undefined;
		do {
			const page = await bucket.list({
				prefix: `ckpt/${epoch}/`,
				delimiter: "/",
				...(idCursor ? { cursor: idCursor } : {}),
			});
			for (const p of page.delimitedPrefixes) {
				const m = /\/(\d{12})\/$/.exec(p);
				if (m) latestId = Math.max(latestId, Number(m[1]));
			}
			idCursor = page.truncated ? page.cursor : undefined;
		} while (idCursor);
		if (latestId < 0) continue;
		const prefix = checkpointPrefix(epoch, latestId);
		const manifests: R2Object[] = [];
		let at: string | undefined;
		do {
			const page = await bucket.list({
				prefix: `${prefix}manifest.`,
				...(at ? { cursor: at } : {}),
			});
			manifests.push(...page.objects.filter((o) => checkpointFile(o.key)?.manifest));
			at = page.truncated ? page.cursor : undefined;
		} while (at);
		manifests.sort(byPublication);
		const newest = manifests[0];
		out.push({
			epoch,
			latestJournalId: latestId,
			lastBackupAt: newest ? newest.uploaded.toISOString() : null,
		});
	}
	out.sort((a, b) => (b.lastBackupAt ?? "").localeCompare(a.lastBackupAt ?? ""));
	return out;
}

/** A file the manifest names is missing or fails its checks: no load of this write succeeds. */
export class CorruptCheckpoint extends Error {}

/**
 * Loads the newest checkpoint of an epoch (latestCheckpoint) into an empty database. When a file
 * it names is missing or corrupt, `reset` empties the database and the write published before it
 * at the same id is loaded instead, and so on; another id is never chosen. Signature checks
 * apply to each, and a failed read or a schema mismatch throws as it is. Null when the epoch has
 * no checkpoint.
 */
export async function loadLatestCheckpoint(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	o: {
		epoch: string;
		atOrBefore?: number | undefined;
		hmacKey?: string | undefined;
		schemaVersion: number;
		accountId: string;
	},
	reset: () => void,
): Promise<Manifest | null> {
	let failed: CorruptCheckpoint | null = null;
	let failedId = 0;
	for await (const m of checkpoints(
		bucket,
		o.epoch,
		o.atOrBefore ?? Number.MAX_SAFE_INTEGER,
		o.hmacKey,
	)) {
		if (failed) {
			if (m.journalId !== failedId) break;
			console.warn(`restore: ${failed.message}; loading the write before it`);
			reset();
		}
		try {
			await loadCheckpoint(storage, bucket, m, o.schemaVersion, o.accountId);
			return m;
		} catch (e) {
			if (!(e instanceof CorruptCheckpoint)) throw e;
			failed = e;
			failedId = m.journalId;
		}
	}
	if (failed) throw failed;
	return null;
}

/**
 * Deletes every row of every checkpointed table (the replica, before loading a new base), and the
 * credentials no checkpoint carries: passkeys a replica replayed from an older journal, and
 * challenges.
 */
export function wipe(storage: DurableObjectStorage): void {
	storage.transactionSync(() => {
		for (const t of checkpointTables(storage.sql)) storage.sql.exec(`DELETE FROM "${t.name}"`);
		storage.sql.exec("DELETE FROM passkey");
		storage.sql.exec("DELETE FROM webauthn_challenge");
		storage.sql.exec("DELETE FROM sqlite_sequence WHERE name <> 'journal'");
		// Derived by triggers; emptied here so loading rebuilds it from nothing.
		storage.sql.exec("DELETE FROM mailbox_thread");
		// The deletes above fired the GC triggers. Only the live object collects blob garbage.
		storage.sql.exec("DELETE FROM gc_candidate");
	});
}

/** Tables and columns of the current schema that a checkpoint may name. */
export type KnownTables = Map<string, { rowid: boolean; cols: Set<string> }>;

export function knownTables(sql: SqlStorage): KnownTables {
	return new Map(
		[...checkpointTables(sql), { name: "sqlite_sequence", rowid: false }].map((t) => [
			t.name,
			{
				rowid: t.rowid,
				cols: new Set(columnsOf(sql, t.name).map((c) => c.name)),
			},
		]),
	);
}

/**
 * Why a manifest can't be loaded into this schema and account, before any page is read, or null.
 * `schema`: the checkpoint may be sound but this code can't load it (another account, a newer
 * schema or format); otherwise it is malformed or names another checkpoint.
 */
export function manifestProblem(
	m: Manifest,
	at: { epoch: string; journalId: number },
	schemaVersion: number,
	accountId: string,
): { error: string; schema: boolean } | null {
	if (m?.format !== 1) return { error: `unknown checkpoint format ${m?.format}`, schema: true };
	if (m.epoch !== at.epoch || m.journalId !== at.journalId)
		return { error: "manifest names another checkpoint", schema: false };
	if (m.accountId !== accountId)
		return { error: `checkpoint is for account ${m.accountId}`, schema: true };
	if (!(m.schemaVersion <= schemaVersion))
		return {
			error: `checkpoint schema ${m.schemaVersion} is newer than ${schemaVersion}`,
			schema: true,
		};
	if (!Array.isArray(m.files)) return { error: "manifest lists no files", schema: false };
	const prefix = checkpointPrefix(m.epoch, m.journalId);
	const seen = new Set<string>();
	for (const f of m.files) {
		if (
			typeof f?.key !== "string" ||
			!f.key.startsWith(prefix) ||
			f.key.slice(prefix.length).includes("/")
		)
			return { error: `${f?.key} is outside ${prefix}`, schema: false };
		// Loading would insert the page's rows twice.
		if (seen.has(f.key)) return { error: `${f.key} is listed twice`, schema: false };
		seen.add(f.key);
	}
	return null;
}

/**
 * A manifest file that loading skips: a table this schema no longer backs up. With no schema to
 * check against (`known` null), every table NO_LONGER_JOURNALED names.
 */
export function skippedFile(f: Manifest["files"][number], known: KnownTables | null): boolean {
	return !known?.has(f.table) && NO_LONGER_JOURNALED.has(f.table);
}

export type PageCheck =
	| { ok: true; columns: string[]; rows: Encoded[][] }
	| { ok: false; error: string; schema: boolean };

/**
 * The checks loading applies to one page: checksum, row count, a header naming the table's
 * columns, and rows of that width. `schema`: the page is intact but names a table or column this
 * schema lacks.
 */
export async function checkPage(
	bytes: Uint8Array,
	f: Manifest["files"][number],
	/** null: no schema to check the table and columns against. */
	known: KnownTables | null,
): Promise<PageCheck> {
	const table = known ? known.get(f.table) : null;
	if (table === undefined)
		return {
			ok: false,
			error: `${f.key}: unknown table ${f.table}`,
			schema: true,
		};
	if ((await sha256Hex(bytes)) !== f.sha256)
		return { ok: false, error: `${f.key} checksum mismatch`, schema: false };
	const [head, ...lines] = new TextDecoder().decode(bytes).split("\n").filter(Boolean);
	if (lines.length !== f.rows)
		return {
			ok: false,
			error: `${f.key} has ${lines.length} rows, not ${f.rows}`,
			schema: false,
		};
	let names: unknown;
	let rows: Encoded[][];
	try {
		names = JSON.parse(head as string);
		rows = lines.map((l) => JSON.parse(l) as Encoded[]);
	} catch {
		return { ok: false, error: `${f.key} is not JSON lines`, schema: false };
	}
	// Rows need at least one column to go in (`INSERT VALUES ()` fails), and no column is unnamed.
	if (
		!Array.isArray(names) ||
		(lines.length > 0 && !names.length) ||
		!names.every((c) => typeof c === "string" && c.length > 0)
	)
		return { ok: false, error: `${f.key}: no column header`, schema: false };
	if (table && !names.every((c) => table.cols.has(c) || (c === "_rowid_" && table.rowid)))
		return {
			ok: false,
			error: `${f.key}: columns don't match table ${f.table}`,
			schema: true,
		};
	const columns = (names as string[]).map((c) => (c === "_rowid_" ? "rowid" : `"${c}"`));
	if (rows.some((r) => !Array.isArray(r) || r.length !== columns.length))
		return {
			ok: false,
			error: `${f.key}: a row doesn't match its columns`,
			schema: false,
		};
	return { ok: true, columns, rows };
}

/** Prefix of the scratch tables retention loads a checkpoint into (src/backup/retention.ts). */
const SCRATCH = "_ckv_";

/** Drops every scratch table (and with it, its indexes). */
export function dropScratch(sql: SqlStorage): void {
	const names = sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, ?) = ?",
			SCRATCH.length,
			SCRATCH,
		)
		.toArray();
	for (const { name } of names) sql.exec(`DROP TABLE IF EXISTS "${name}"`);
}

const NAME = String.raw`(?:"[^"]+"|\w+)`;
const CREATE_TABLE = new RegExp(
	String.raw`^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`,
	"i",
);
const CREATE_UNIQUE = new RegExp(
	String.raw`^\s*CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+${NAME}`,
	"i",
);

/**
 * The scratch copy of `table`: its columns, constraints and unique indexes, without triggers or
 * rows. Created on first use.
 */
function scratchTable(sql: SqlStorage, table: string): string {
	const name = `${SCRATCH}${table}`;
	const exists = sql
		.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)
		.toArray().length;
	if (exists) return name;
	const def = sql
		.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", table)
		.toArray()[0]?.sql;
	if (!def || !CREATE_TABLE.test(def)) throw new Error(`no definition of table ${table}`);
	sql.exec(def.replace(CREATE_TABLE, `CREATE TABLE "${name}"`));
	const indexes = sql
		.exec<{ name: string; sql: string }>(
			"SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
			table,
		)
		.toArray();
	for (const i of indexes)
		if (CREATE_UNIQUE.test(i.sql))
			sql.exec(
				i.sql.replace(CREATE_UNIQUE, `CREATE UNIQUE INDEX "${SCRATCH}${i.name}" ON "${name}"`),
			);
	return name;
}

/**
 * Inserts a checked page into the scratch copy of its table the way loadCheckpoint inserts it, so
 * a page that would fail to load (a duplicate key, a NOT NULL or CHECK violation, a value of the
 * wrong type) throws here. Pages of one checkpoint accumulate until dropScratch().
 */
export function loadScratchPage(
	sql: SqlStorage,
	f: Manifest["files"][number],
	page: { columns: string[]; rows: Encoded[][] },
): void {
	if (f.table === "sqlite_sequence") {
		restoreSequence(sql, scratchTable(sql, f.table), page.rows);
		return;
	}
	const name = scratchTable(sql, f.table);
	const verb = f.table === "idempotency" ? "INSERT OR REPLACE" : "INSERT";
	const insert = `${verb} INTO "${name}" (${page.columns.join(", ")}) VALUES (${page.columns.map(() => "?").join(", ")})`;
	for (const r of page.rows) sql.exec(insert, ...r.map(decodeArg)).toArray();
}

/** Loads a checkpoint into an empty database, verifying every file's checksum and row count. */
export async function loadCheckpoint(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	m: Manifest,
	schemaVersion: number,
	accountId: string,
): Promise<void> {
	// Names from R2 go into SQL, so each must be a table and columns this schema has.
	const problem = manifestProblem(m, m, schemaVersion, accountId);
	if (problem)
		throw problem.schema ? new Error(problem.error) : new CorruptCheckpoint(problem.error);
	const known = knownTables(storage.sql);
	const sequence: Encoded[][] = [];
	for (const f of m.files) {
		if (skippedFile(f, known)) continue;
		if (!known.has(f.table)) throw new Error(`${f.key}: unknown table ${f.table}`);
		const obj = await bucket.get(f.key);
		if (!obj) throw new CorruptCheckpoint(`${f.key} missing`);
		const page = await checkPage(new Uint8Array(await obj.arrayBuffer()), f, known);
		if (!page.ok) throw page.schema ? new Error(page.error) : new CorruptCheckpoint(page.error);
		const { columns, rows } = page;
		if (f.table === "sqlite_sequence") {
			sequence.push(...rows);
			continue;
		}
		// The outbox trigger may have written a ledger row already; the checkpoint's copy wins.
		const verb = f.table === "idempotency" ? "INSERT OR REPLACE" : "INSERT";
		const insert = `${verb} INTO "${f.table}" (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
		storage.transactionSync(() => {
			for (const r of rows) storage.sql.exec(insert, ...r.map(decodeArg)).toArray();
		});
	}
	// Restored last, so replayed inserts get the same AUTOINCREMENT ids as the original.
	storage.transactionSync(() => restoreSequence(storage.sql, "sqlite_sequence", sequence));
}

/**
 * Writes checkpointed sqlite_sequence rows into `table` (sqlite_sequence, or its scratch copy),
 * each replacing the row of its name. The journal's own counter is never restored.
 */
function restoreSequence(sql: SqlStorage, table: string, rows: Encoded[][]): void {
	for (const [name, seq] of rows) {
		if (name === "journal") continue;
		sql.exec(`DELETE FROM "${table}" WHERE name = ?`, decodeArg(name ?? null));
		sql.exec(
			`INSERT INTO "${table}" (name, seq) VALUES (?, ?)`,
			decodeArg(name ?? null),
			decodeArg(seq ?? null),
		);
	}
}

/**
 * Per-table SHA-256 over every checkpointed row, for restore drills. One synchronous pass with
 * no await, so no other request writes between pages and the digests are of one state.
 */
export function tableDigest(sql: SqlStorage): Record<string, string> {
	const out: Record<string, string> = {};
	const enc = new TextEncoder();
	for (const t of checkpointTables(sql)) {
		const h = new Sha256();
		// The column line repeats per page; hash only the rows so paging doesn't change the digest.
		for (const p of tablePages(sql, t))
			h.update(enc.encode(p.text.slice(p.text.indexOf("\n") + 1)));
		out[t.name] = h.hex();
	}
	return out;
}

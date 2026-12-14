// SPDX-License-Identifier: AGPL-3.0-only
// Backup retention: checkpoints are kept 35 days, and the newest checkpoint of
// the current epoch is always kept. Journal files that no retained checkpoint needs go with them.
import { sha256Hex } from "../util/ids";
import {
	byPublication,
	checkPage,
	checkpointFile,
	checkpointPrefix,
	dropScratch,
	type KnownTables,
	knownTables,
	loadScratchPage,
	type Manifest,
	manifestProblem,
	skippedFile,
} from "./checkpoint";
import { hmacSince, verify } from "./sign";

export const RETENTION_MS = 35 * 86_400_000;

export interface RetentionResult {
	/** Oldest retained checkpoint of the current epoch, or null when it has none. */
	floor: number | null;
	/** True while a checkpoint of another epoch is retained. */
	otherEpochs: boolean;
	deletedCheckpoints: number;
	deletedJournals: number;
	/** R2 calls this pass made. */
	ops: number;
	/** The budget ran out before every check or delete was done: run again. `floor` is then null. */
	partial: boolean;
}

/** R2 calls one pass may make, so it stays well under the per-invocation subrequest limit. */
export const PRUNE_BUDGET = 300;
/** R2 calls a pass keeps for deletes: verification stops before it spends them. */
const DELETE_RESERVE = 50;
/** Wall time a pass may spend verifying checkpoint pages; the rest waits for the next pass. */
const VERIFY_MS = 10_000;
/** backup_state key of the verification cache. */
export const VERIFIED_KEY = "retention_verified";

/**
 * What a pass needs from the live object: the schema to check pages against, as a restore would,
 * backup_state for the verification cache, and the scratch tables pages are loaded into. Without
 * it, pages are checked for checksums, row counts and shape only, and nothing is cached.
 */
export interface RetentionContext {
	sql: SqlStorage;
	schemaVersion: number;
	accountId: string;
	getState(key: string): string | undefined;
	setState(key: string, value: string | null): void;
	/** Runs `fn` in one transaction (DurableObjectStorage.transactionSync). */
	transactionSync<T>(fn: () => T): T;
}

/** Counts R2 calls; deletes stop once `budget` is spent (listing must finish to decide). */
class Ops {
	n = 0;
	partial = false;
	readonly started = Date.now();
	constructor(readonly budget: number) {}
	spend(): boolean {
		if (this.n >= this.budget) {
			this.partial = true;
			return false;
		}
		return true;
	}
	/** Whether verification may make another read and still leave the delete reserve. */
	mayVerify(): boolean {
		const reserve = Math.min(DELETE_RESERVE, Math.floor(this.budget / 3));
		return this.n < this.budget - reserve && Date.now() - this.started < VERIFY_MS;
	}
}

/** What a pass needs of a listed R2 object. */
interface Listed {
	key: string;
	etag: string;
	uploaded: Date;
}

/** backup_state key of the R2 listing a pass continues or reuses (table `retention_listing`). */
export const LISTING_KEY = "retention_listing";
/** A listing in progress that no page has extended for this long is dropped and R2 listed afresh. */
export const LISTING_IDLE_MS = 15 * 60_000;
/** A finished listing is reused for this long after its last page, then R2 is listed afresh. */
export const LISTED_MAX_AGE_MS = 15 * 60_000;
/** Rows read from `retention_listing` at a time. */
const LISTING_BATCH = 1000;
/** Everything retention looks at, listed in this order. */
const ROOTS = ["journal/", "ckpt/"];

/**
 * Progress of a listing: when its last page committed, the root being listed and the cursor
 * within it. `root` is ROOTS.length once the listing is finished.
 */
interface ListingState {
	at: number;
	root: number;
	cursor: string | null;
}

/** Whether a kept listing may be continued (in progress) or reused (finished). */
function fresh(state: ListingState | null, now: number): state is ListingState {
	if (!state || typeof state.at !== "number" || !(state.root >= 0 && state.root <= ROOTS.length))
		return false;
	const age = now - state.at;
	return state.root === ROOTS.length ? age < LISTED_MAX_AGE_MS : age < LISTING_IDLE_MS;
}

function dropListing(ctx: RetentionContext): void {
	ctx.transactionSync(() => {
		ctx.sql.exec("DELETE FROM retention_listing");
		ctx.setState(LISTING_KEY, null);
	});
}

/**
 * What a pass reads of its R2 listing, a bounded part at a time: one epoch's checkpoint files, or
 * a batch of journal files. With a context the listing lives in `retention_listing`.
 */
interface Inventory {
	/** Epochs with anything listed under `root`. */
	epochs(root: string): string[];
	/** Every listed object under `ckpt/<epoch>/`, in key order. */
	checkpointFiles(epoch: string): Listed[];
	/** Whether a journal file of `epoch` was uploaded at or after `t`. */
	journalSince(epoch: string, t: number): boolean;
	/**
	 * Up to `limit` journal files of `epoch` after key `after`, in key order, whose name ends at or
	 * before journal id `to` and that were uploaded before `before`.
	 */
	journals(epoch: string, after: string, to: number, before: number, limit: number): Listed[];
	/** Keys just deleted: no longer listed. */
	forget(keys: string[]): void;
}

/** The last journal id a journal file's name covers, or null for any other name. */
const journalEnd = (key: string) => {
	const to = /-(\d{12})\.jsonl$/.exec(key)?.[1];
	return to === undefined ? null : Number(to);
};

/** First key after every key under `prefix` (which ends in "/"). */
const pastPrefix = (prefix: string) => `${prefix.slice(0, -1)}0`;

/** The epoch segment of a key under `root`, or null. */
function epochOf(key: string, root: string): string | null {
	if (!key.startsWith(root)) return null;
	const end = key.indexOf("/", root.length);
	return end > root.length ? key.slice(root.length, end) : null;
}

/** A listing held in memory (a pass without a context). */
function memoryInventory(listed: Listed[]): Inventory {
	let all = listed;
	return {
		epochs: (root) => [
			...new Set(all.map((o) => epochOf(o.key, root)).filter((e): e is string => e !== null)),
		],
		checkpointFiles: (epoch) => all.filter((o) => o.key.startsWith(`ckpt/${epoch}/`)),
		journalSince: (epoch, t) =>
			all.some((o) => o.key.startsWith(`journal/${epoch}/`) && o.uploaded.getTime() >= t),
		journals: (epoch, after, to, before, limit) =>
			all
				.filter((o) => {
					const end = journalEnd(o.key);
					return (
						o.key.startsWith(`journal/${epoch}/`) &&
						o.key > after &&
						end !== null &&
						end <= to &&
						o.uploaded.getTime() < before
					);
				})
				.slice(0, limit),
		forget: (keys) => {
			const gone = new Set(keys);
			all = all.filter((o) => !gone.has(o.key));
		},
	};
}

/** The listing in `retention_listing`, read by key range so a pass never holds all of it. */
function sqlInventory(sql: SqlStorage): Inventory {
	type Row = { key: string; etag: string; uploaded: number };
	const toListed = (r: Row): Listed => ({
		key: r.key,
		etag: r.etag,
		uploaded: new Date(r.uploaded),
	});
	const cap = (n: number) => (Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER);
	return {
		epochs: (root) => {
			// One seek per epoch: past each epoch's keys to the next one.
			const out: string[] = [];
			let after = root;
			for (;;) {
				const r = sql
					.exec<{ key: string }>(
						"SELECT key FROM retention_listing WHERE key > ? AND key < ? ORDER BY key LIMIT 1",
						after,
						pastPrefix(root),
					)
					.toArray()[0];
				if (!r) return out;
				const epoch = epochOf(r.key, root);
				if (epoch === null) {
					after = r.key;
					continue;
				}
				out.push(epoch);
				after = pastPrefix(`${root}${epoch}/`);
			}
		},
		checkpointFiles: (epoch) => {
			const prefix = `ckpt/${epoch}/`;
			const out: Listed[] = [];
			let after = prefix;
			for (;;) {
				const rows = sql
					.exec<Row>(
						"SELECT key, etag, uploaded FROM retention_listing WHERE key > ? AND key < ? ORDER BY key LIMIT ?",
						after,
						pastPrefix(prefix),
						LISTING_BATCH,
					)
					.toArray();
				for (const r of rows) out.push(toListed(r));
				if (rows.length < LISTING_BATCH) return out;
				after = (rows[rows.length - 1] as Row).key;
			}
		},
		journalSince: (epoch, t) => {
			const prefix = `journal/${epoch}/`;
			return (
				sql
					.exec(
						"SELECT 1 FROM retention_listing WHERE key >= ? AND key < ? AND uploaded >= ? LIMIT 1",
						prefix,
						pastPrefix(prefix),
						t,
					)
					.toArray().length > 0
			);
		},
		journals: (epoch, after, to, before, limit) => {
			const prefix = `journal/${epoch}/`;
			// `<from>-<to>.jsonl` with 12-digit ids: the last 18 characters are `to` and the suffix.
			return sql
				.exec<Row>(
					`SELECT key, etag, uploaded FROM retention_listing
					WHERE key > ? AND key < ? AND substr(key, -19, 1) = '-' AND substr(key, -6) = '.jsonl'
					AND substr(key, -18, 12) NOT GLOB '*[^0-9]*' AND CAST(substr(key, -18, 12) AS INTEGER) <= ? AND uploaded < ?
					ORDER BY key LIMIT ?`,
					after > prefix ? after : prefix,
					pastPrefix(prefix),
					cap(to),
					cap(before),
					limit,
				)
				.toArray()
				.map(toListed);
		},
		forget: (keys) => {
			for (let i = 0; i < keys.length; i += LISTING_BATCH)
				sql.exec(
					"DELETE FROM retention_listing WHERE key IN (SELECT value FROM json_each(?))",
					JSON.stringify(keys.slice(i, i + LISTING_BATCH)),
				);
		},
	};
}

/**
 * Every object under ROOTS. With a context, each listed page and the cursor after it commit
 * together, so a listing longer than one pass's budget continues in the next pass, and a finished
 * one is reused until a pass ends whole (or LISTED_MAX_AGE_MS after its last page; one in
 * progress expires LISTING_IDLE_MS after its last page); the pass then reads it from SQLite a
 * bounded part at a time. Null when the budget stopped the listing; at least one page is listed
 * per pass.
 */
async function inventory(
	bucket: R2Bucket,
	ops: Ops,
	ctx: RetentionContext | undefined,
): Promise<Inventory | null> {
	if (!ctx) {
		const out: Listed[] = [];
		for (const prefix of ROOTS) {
			let cursor: string | undefined;
			do {
				ops.n++;
				const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
				out.push(...page.objects);
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		}
		return memoryInventory(out);
	}
	let state: ListingState | null = null;
	try {
		state = JSON.parse(ctx.getState(LISTING_KEY) ?? "null") as ListingState | null;
	} catch {
		// Unreadable: list again.
	}
	if (!fresh(state, Date.now())) {
		dropListing(ctx);
		state = { at: Date.now(), root: 0, cursor: null };
	}
	let pages = 0;
	while (state.root < ROOTS.length) {
		if (pages > 0 && !ops.mayVerify()) return null;
		ops.n++;
		pages++;
		const prefix = ROOTS[state.root] as string;
		const page = await bucket.list({ prefix, ...(state.cursor ? { cursor: state.cursor } : {}) });
		const next: ListingState = page.truncated
			? { at: Date.now(), root: state.root, cursor: page.cursor }
			: { at: Date.now(), root: state.root + 1, cursor: null };
		ctx.transactionSync(() => {
			for (const o of page.objects)
				ctx.sql.exec(
					"INSERT OR REPLACE INTO retention_listing (key, etag, uploaded) VALUES (?, ?, ?)",
					o.key,
					o.etag,
					o.uploaded.getTime(),
				);
			ctx.setState(LISTING_KEY, JSON.stringify(next));
		});
		state = next;
	}
	return sqlInventory(ctx.sql);
}

/** R2 calls deleting `n` keys takes. */
const deleteCalls = (n: number) => Math.ceil(n / 1000);

/**
 * Deletes `keys`, manifests first (an interrupted delete then leaves an incomplete checkpoint,
 * never a manifest naming missing files). False when the budget stopped it before the end.
 */
async function deleteKeys(
	bucket: R2Bucket,
	keys: string[],
	ops: Ops,
	inv: Inventory,
): Promise<boolean> {
	const isManifest = (k: string) => checkpointFile(k)?.manifest === true;
	const ordered = [...keys.filter(isManifest), ...keys.filter((k) => !isManifest(k))];
	for (let i = 0; i < ordered.length; i += 1000) {
		if (!ops.spend()) return false;
		ops.n++;
		const batch = ordered.slice(i, i + 1000);
		await bucket.delete(batch);
		// A kept listing no longer names them.
		inv.forget(batch);
	}
	return true;
}

/**
 * One checkpoint write: a manifest and the pages its generation token names. Files of an id that
 * no `manifest.<token>.json` claims belong to its `manifest.json` (an older release's checkpoint)
 * when there is one and they were uploaded before it (a manifest is written after its pages), and
 * otherwise to the write their token names, which has no manifest yet.
 */
interface Found {
	id: number;
	/** Generation token; "" for `manifest.json` and the files that go with it. */
	gen: string;
	files: Listed[];
	manifest: Listed | null;
	/** Newest upload among its files. */
	newest: number;
}

/**
 * Every checkpoint write in a listing of checkpoint files, newest first: by id, then a published
 * write by its manifest (byPublication, as a restore orders them), then an unpublished one by its
 * newest file.
 */
function checkpointsOf(listed: Listed[]): Found[] {
	const parsed = listed.flatMap((o) => {
		const f = checkpointFile(o.key);
		return f ? [{ o, ...f }] : [];
	});
	const claimed = new Set<string>();
	/** Upload time of each id's `manifest.json`. */
	const legacy = new Map<number, number>();
	for (const f of parsed)
		if (f.manifest) {
			if (f.gen === null) legacy.set(f.id, f.o.uploaded.getTime());
			else claimed.add(`${f.id}/${f.gen}`);
		}
	const groups = new Map<string, Found>();
	for (const f of parsed) {
		const legacyAt = legacy.get(f.id);
		const own =
			f.gen !== null &&
			(claimed.has(`${f.id}/${f.gen}`) ||
				legacyAt === undefined ||
				f.o.uploaded.getTime() > legacyAt);
		const gen = own ? (f.gen as string) : "";
		const k = `${f.id}/${gen}`;
		let c = groups.get(k);
		if (!c) {
			c = { id: f.id, gen, files: [], manifest: null, newest: 0 };
			groups.set(k, c);
		}
		c.files.push(f.o);
		c.newest = Math.max(c.newest, f.o.uploaded.getTime());
		if (f.manifest) c.manifest = f.o;
	}
	const at = (c: Found) => c.manifest ?? { key: c.gen, uploaded: new Date(c.newest) };
	return [...groups.values()].sort((a, b) => b.id - a.id || byPublication(at(a), at(b)));
}

/** One version of an R2 object: a rewrite changes its upload time, even with the same bytes. */
const version = (o: Listed) => `${o.etag}:${o.uploaded.getTime()}`;

/** Whether `got` (a read) is the version `o` (the listing) names. */
const sameVersion = (got: R2Object, o: Listed) =>
	got.etag === o.etag && got.uploaded.getTime() === o.uploaded.getTime();

/** Every file of a checkpoint with its version, in key order: what a verdict was decided on. */
const generationOf = (files: Listed[]) =>
	files
		.map((f) => `${f.key} ${version(f)}`)
		.sort()
		.join("\n");

/** Every object (or, with a delimiter, prefix) under `prefix`, listed afresh. */
async function listAfresh(
	bucket: R2Bucket,
	prefix: string,
	ops: Ops,
	delimiter?: string,
): Promise<{ objects: Listed[]; prefixes: string[] }> {
	const out = { objects: [] as Listed[], prefixes: [] as string[] };
	let cursor: string | undefined;
	do {
		ops.n++;
		const page = await bucket.list({
			prefix,
			...(delimiter ? { delimiter } : {}),
			...(cursor ? { cursor } : {}),
		});
		out.objects.push(...page.objects);
		out.prefixes.push(...page.delimitedPrefixes);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out;
}

/**
 * Whether a floor an earlier pass released still holds, listed afresh now: R2 has no epoch but
 * `epoch` under either root (a restore published since), and no checkpoint of `epoch` below
 * `floor`. A blob GC continuation checks it before each run deletes anything. `ops`: R2 calls made.
 */
export async function floorHolds(
	bucket: R2Bucket,
	epoch: string,
	floor: number,
): Promise<{ ok: boolean; ops: number }> {
	const ops = new Ops(Number.POSITIVE_INFINITY);
	for (const root of ROOTS)
		for (const pre of (await listAfresh(bucket, root, ops, "/")).prefixes) {
			const e = epochOf(pre, root);
			if (e !== null && e !== epoch) return { ok: false, ops: ops.n };
		}
	for (const p of (await listAfresh(bucket, `ckpt/${epoch}/`, ops, "/")).prefixes) {
		const m = /\/(\d{12})\/$/.exec(p);
		if (m && Number(m[1]) < floor) return { ok: false, ops: ops.n };
	}
	return { ok: true, ops: ops.n };
}

/** List calls a listing of `n` objects takes. */
const listCalls = (n: number) => Math.max(1, Math.ceil(n / 1000));

/**
 * What R2 holds now for some checkpoint ids of one epoch, listed during the pass: `groups(id)` is
 * undefined for an id it didn't list, and `ids` is every checkpoint id the epoch has now.
 */
interface Fresh {
	groups(id: number): Found[] | undefined;
	ids: Set<number>;
}

/**
 * Lists `ids` of `epoch` afresh: the whole epoch, or each id's prefix and the epoch's ids
 * (delimited), whichever takes fewer calls by the pass's listing (`counts`: listed files per id,
 * `total`: all of the epoch's). Null, with no call made, when that takes more than `room` calls.
 */
async function listFresh(
	bucket: R2Bucket,
	epoch: string,
	ids: number[],
	counts: Map<number, number>,
	total: number,
	ops: Ops,
	room: number,
): Promise<Fresh | null> {
	const whole = listCalls(total);
	const each =
		listCalls(counts.size) + ids.reduce((n, id) => n + listCalls(counts.get(id) ?? 0), 0);
	if (Math.min(whole, each) > room) return null;
	const byId = new Map<number, Found[]>();
	const group = (objects: Listed[]) => {
		for (const c of checkpointsOf(objects)) {
			const at = byId.get(c.id) ?? [];
			at.push(c);
			byId.set(c.id, at);
		}
	};
	if (whole <= each) {
		group((await listAfresh(bucket, `ckpt/${epoch}/`, ops)).objects);
		return { groups: (id) => byId.get(id) ?? [], ids: new Set(byId.keys()) };
	}
	const all = new Set<number>();
	for (const p of (await listAfresh(bucket, `ckpt/${epoch}/`, ops, "/")).prefixes) {
		const m = /\/(\d{12})\/$/.exec(p);
		if (m) all.add(Number(m[1]));
	}
	const listed = new Set(ids);
	for (const id of listed) {
		byId.set(id, []);
		group((await listAfresh(bucket, checkpointPrefix(epoch, id), ops)).objects);
	}
	return { groups: (id) => (listed.has(id) ? (byId.get(id) ?? []) : undefined), ids: all };
}

/** Whether `fresh` holds checkpoint write `c` exactly as the pass listed it. */
const unchanged = (fresh: Fresh, c: Found) => {
	const now = fresh.groups(c.id)?.find((g) => g.gen === c.gen);
	return !!now && generationOf(now.files) === generationOf(c.files);
};

/**
 * Verification results that survive between passes (backup_state `retention_verified`), each
 * keyed by the version of every file of its checkpoint. `ok`: manifest key -> `<version>|
 * <createdAt>` of a valid checkpoint. `bad`: manifest key -> `<version>|<invalid|unverifiable>`.
 * `loading`: the checkpoint whose pages are in the scratch tables, and `pages`: those pages ->
 * `<version>|<sha256>|<rows>`. `id` covers what else a verdict depends on: the signing key, the
 * signing cutover, the account and the schema.
 */
interface Cache {
	id: string;
	ok: Record<string, string>;
	bad: Record<string, string>;
	loading: string | null;
	pages: Record<string, string>;
}

/**
 * - `valid`: loads as a restore would load it (signature or the signing cutover; format, epoch,
 *   journal id, account and schema; every named file present with its checksum, row count and
 *   columns; every row inserted into a scratch copy of its table without a constraint failure).
 * - `invalid`: malformed, incomplete or corrupt: no restore can use it.
 * - `unverifiable`: this pass can't show that it loads (unsigned outside the cutover, signed with
 *   another key, another account, a newer schema, a row its table refuses): never deleted for
 *   it, never an anchor, and it never lets anything else be deleted.
 * - `unfinished`: the pass ran out of budget; verification continues in the next one.
 * - `changed`: a read returned another version than the listing names (a checkpoint written again,
 *   or a stale listing): nothing is decided, and the next pass lists afresh.
 * A failed or empty read of a listed object throws: an uncertain read stops the pass.
 */
type Verdict =
	| { kind: "valid"; createdAt: number }
	| { kind: "invalid" | "unverifiable" | "unfinished" | "changed" };

interface Pass {
	key: string | undefined;
	unsignedOk: (id: number) => boolean;
	ctx: RetentionContext | undefined;
	known: KnownTables | null;
	cache: Cache;
}

const save = (pass: Pass) => pass.ctx?.setState(VERIFIED_KEY, JSON.stringify(pass.cache));

/** Empties the scratch tables, so the next checkpoint loads into nothing. */
function endLoad(pass: Pass): void {
	if (pass.cache.loading === null && !Object.keys(pass.cache.pages).length) return;
	pass.cache.loading = null;
	pass.cache.pages = {};
	const ctx = pass.ctx;
	if (!ctx) return;
	ctx.transactionSync(() => {
		dropScratch(ctx.sql);
		save(pass);
	});
}

/**
 * Whether a scratch load failed on the page's own data: a constraint or type SQLite refuses, a
 * value the decoder refuses, or a table this schema can't copy. Those fail the same way every
 * time, so the verdict is cached.
 */
function refused(e: unknown): boolean {
	const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
	return /SQLITE_(CONSTRAINT|MISMATCH|TOOBIG|RANGE)\b|^InvalidCharacterError:|no definition of table/.test(
		msg,
	);
}

async function verifyCheckpoint(
	bucket: R2Bucket,
	c: Found,
	epoch: string,
	ops: Ops,
	pass: Pass,
): Promise<Verdict> {
	const manifest = c.manifest as Listed;
	const others = await sha256Hex(
		new TextEncoder().encode(generationOf(c.files.filter((f) => f !== manifest))),
	);
	const ver = `${version(manifest)}/${others}`;
	const hit = (r: string | undefined) =>
		r?.startsWith(`${ver}|`) ? r.slice(ver.length + 1) : null;
	const ok = hit(pass.cache.ok[manifest.key]);
	if (ok !== null) return { kind: "valid", createdAt: Number(ok) };
	const bad = hit(pass.cache.bad[manifest.key]);
	if (bad === "invalid" || bad === "unverifiable") return { kind: bad };
	const loadId = `${manifest.key}|${ver}`;
	const v = await checkCheckpoint(bucket, c, epoch, ops, pass, loadId);
	if (v.kind === "unfinished" || v.kind === "changed") return v;
	if (v.kind === "valid") pass.cache.ok[manifest.key] = `${ver}|${v.createdAt}`;
	else pass.cache.bad[manifest.key] = `${ver}|${v.kind}`;
	// Another checkpoint's partial load (one decided before its pages) stays for the next pass.
	if (pass.cache.loading === loadId) endLoad(pass);
	return v;
}

async function checkCheckpoint(
	bucket: R2Bucket,
	c: Found,
	epoch: string,
	ops: Ops,
	pass: Pass,
	loadId: string,
): Promise<Verdict> {
	const manifest = c.manifest as Listed;
	if (!ops.mayVerify()) return { kind: "unfinished" };
	ops.n++;
	const obj = await bucket.get(manifest.key);
	if (!obj) throw new Error(`retention: listed manifest ${manifest.key} could not be read`);
	if (!sameVersion(obj, manifest)) return { kind: "changed" };
	const bytes = new Uint8Array(await obj.arrayBuffer());
	let m: Manifest;
	try {
		m = JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
	} catch {
		return { kind: "invalid" };
	}
	const createdAt = typeof m?.createdAt === "string" ? Date.parse(m.createdAt) : Number.NaN;
	if (!Number.isFinite(createdAt)) return { kind: "invalid" };
	try {
		await verify(pass.key, manifest.key, bytes, obj.customMetadata, async () =>
			pass.unsignedOk(c.id),
		);
	} catch {
		// Signed with another key, or unsigned outside the cutover (an epoch from before the key
		// was set): a restore with the key refuses it, one without may still need it.
		return { kind: "unverifiable" };
	}
	const problem = manifestProblem(
		m,
		{ epoch, journalId: c.id },
		pass.ctx?.schemaVersion ?? Number.MAX_SAFE_INTEGER,
		pass.ctx?.accountId ?? m?.accountId,
	);
	if (problem) return { kind: problem.schema ? "unverifiable" : "invalid" };
	// Loading skips a table this schema no longer backs up, so its pages needn't exist either.
	const files = m.files.filter((f) => !skippedFile(f, pass.known));
	const listed = new Map(c.files.map((f) => [f.key, f]));
	if (!files.every((f) => listed.has(f.key))) return { kind: "invalid" };
	const ctx = pass.ctx;
	if (ctx && pass.cache.loading !== loadId) {
		// Another checkpoint's rows, or none: start this one's load afresh.
		pass.cache.loading = loadId;
		pass.cache.pages = {};
		ctx.transactionSync(() => {
			dropScratch(ctx.sql);
			save(pass);
		});
	}
	for (const f of files) {
		const o = listed.get(f.key) as Listed;
		const done = `${version(o)}|${f.sha256}|${f.rows}`;
		if (pass.cache.pages[f.key] === done) continue;
		if (!ops.mayVerify()) return { kind: "unfinished" };
		ops.n++;
		const page = await bucket.get(f.key);
		if (!page) throw new Error(`retention: listed page ${f.key} could not be read`);
		if (!sameVersion(page, o)) return { kind: "changed" };
		const check = await checkPage(new Uint8Array(await page.arrayBuffer()), f, pass.known);
		if (!check.ok) return { kind: check.schema ? "unverifiable" : "invalid" };
		if (!ctx) {
			pass.cache.pages[f.key] = done;
			continue;
		}
		try {
			// The rows and the record that they are in commit together, so a pass that stops
			// between pages never inserts a page twice.
			ctx.transactionSync(() => {
				loadScratchPage(ctx.sql, f, check);
				pass.cache.pages[f.key] = done;
				save(pass);
			});
		} catch (e) {
			delete pass.cache.pages[f.key];
			// Anything else (storage full, a reset object) says nothing about the checkpoint: the
			// pass stops, and the next one tries again.
			if (!refused(e)) throw e;
			console.warn(`retention: ${f.key} would not load: ${(e as Error).message}`);
			return { kind: "unverifiable" };
		}
	}
	return { kind: "valid", createdAt };
}

/**
 * Prunes backups to the 35-day window. Per epoch it keeps every checkpoint newer than the cutoff
 * and the newest valid one older (the anchor a restore to the window's start replays from), plus
 * the current epoch's newest. A checkpoint is one write: its manifest and the pages its generation
 * token names (checkpointsOf). Checkpoints from the newest down to the anchor are verified, as a
 * restore would load them (every page's checksum, every row inserted into a scratch copy of its
 * table); only valid ones let journal files or blobs go. A verdict is cached by object version,
 * so a later pass doesn't read the checkpoint again, and verification of a large one continues
 * across passes. Checkpoints older than the anchor are deleted without a read, oldest first.
 * The listing may be stale, so before the first delete every checkpoint a decision rests on is
 * listed afresh and must be the write its verdict was decided on: the anchor, each checkpoint
 * about to go (as many, oldest first, as the budget can list and delete), and, before journal
 * files go or the floor is released, every valid checkpoint of that epoch, with no checkpoint id
 * below the oldest kept that the listing lacks. A floor is released only when R2 has no epoch the
 * listing lacks. An invalid checkpoint goes once its newest file is older than the cutoff; one that
 * can't be verified stays. Another epoch is dropped whole once none of its files is newer than the
 * cutoff. Journal files that no retained checkpoint needs go with them. Every read, the signing
 * cutover included, is made before the first delete, and a failed one throws before any.
 */
export async function pruneBackups(
	bucket: R2Bucket,
	currentEpoch: string,
	now = Date.now(),
	budget = PRUNE_BUDGET,
	hmacKey?: string,
	ctx?: RetentionContext,
): Promise<RetentionResult> {
	try {
		const r = await prunePass(bucket, currentEpoch, now, budget, hmacKey, ctx);
		// A whole pass lists afresh next time; a partial one continues from this listing.
		if (ctx && !r.partial) dropListing(ctx);
		return r;
	} catch (e) {
		// An object the listing names may be gone: list again.
		if (ctx) dropListing(ctx);
		throw e;
	}
}

/** One epoch's checkpoints as the pass decided on them. */
interface EpochPlan {
	epoch: string;
	found: Found[];
	/** What goes, newest first, and the anchor that lets the older ones go. */
	gone: Found[];
	anchor: Found | null;
	/** Verified valid: only these let a restore start, and so let anything be deleted. */
	valid: Found[];
	/** Listed files per checkpoint id, and in all. */
	counts: Map<number, number>;
	total: number;
	/** Another epoch with nothing newer than the cutoff: every checkpoint of it goes. */
	dropAll: boolean;
}

async function prunePass(
	bucket: R2Bucket,
	currentEpoch: string,
	now: number,
	budget: number,
	hmacKey: string | undefined,
	ctx: RetentionContext | undefined,
): Promise<RetentionResult> {
	const ops = new Ops(budget);
	const cutoff = now - RETENTION_MS;
	// Read once, outside any catch: an unreadable or forged cutover record stops the pass.
	if (hmacKey) ops.n++;
	const since = await hmacSince(bucket, hmacKey);
	const known = ctx ? knownTables(ctx.sql) : null;
	const keyHash = hmacKey ? (await sha256Hex(new TextEncoder().encode(hmacKey))).slice(0, 16) : "-";
	const cacheId = JSON.stringify([
		keyHash,
		since,
		ctx?.accountId ?? null,
		ctx?.schemaVersion ?? null,
	]);
	let cache: Cache = { id: cacheId, ok: {}, bad: {}, loading: null, pages: {} };
	let saved: Partial<Cache> | null = null;
	try {
		saved = JSON.parse(ctx?.getState(VERIFIED_KEY) ?? "null") as Partial<Cache> | null;
	} catch {
		// Unreadable: verify again.
	}
	if (saved?.id === cacheId) cache = { ...cache, ...saved };
	else if (saved && ctx) {
		// Results under another key, cutover, account or schema: drop them and any partial load.
		cache.loading = "-";
	}

	const inv = await inventory(bucket, ops, ctx);
	if (!inv) {
		// The listing continues in the next pass; nothing is decided before it ends.
		ops.partial = true;
		return {
			floor: null,
			otherEpochs: false,
			deletedCheckpoints: 0,
			deletedJournals: 0,
			ops: ops.n,
			partial: true,
		};
	}
	const ckptEpochs = inv.epochs("ckpt/");
	const journalEpochs = inv.epochs("journal/");

	/** Epochs whose verification didn't finish or whose listing went stale: nothing of theirs goes. */
	const held = new Set<string>();
	/** A read or a fresh listing found other than the listing names: list afresh next pass. */
	let stale = false;
	const plans: EpochPlan[] = [];
	const manifestKeys = new Set<string>();
	for (const epoch of ckptEpochs) {
		const objects = inv.checkpointFiles(epoch);
		const isCurrent = epoch === currentEpoch;
		const found = checkpointsOf(objects);
		for (const c of found) if (c.manifest) manifestKeys.add(c.manifest.key);
		const active = found.some((c) => c.newest >= cutoff) || inv.journalSince(epoch, cutoff);
		const dropAll = !isCurrent && !active;
		const pass: Pass = {
			key: hmacKey,
			unsignedOk: (id: number) => !!since && since.epoch === epoch && id <= since.journalId,
			ctx,
			known,
			cache,
		};
		const valid: Found[] = [];
		const gone: Found[] = [];
		let anchor: Found | null = null;
		let unfinished = false;
		for (const c of found) {
			if (dropAll || anchor !== null) {
				// Older than the anchor (ids grow with time in an epoch): no restore in the window
				// starts here, so its manifest isn't read.
				gone.push(c);
				continue;
			}
			if (!c.manifest) {
				// Abandoned once old; another epoch's recent one may be a restore being written.
				if (c.newest < cutoff) gone.push(c);
				continue;
			}
			const v = await verifyCheckpoint(bucket, c, epoch, ops, pass);
			if (v.kind === "unfinished" || v.kind === "changed") {
				if (v.kind === "changed") stale = true;
				unfinished = true;
				break;
			}
			if (v.kind === "invalid") {
				if (c.newest < cutoff) gone.push(c);
				continue;
			}
			if (v.kind !== "valid") continue;
			valid.push(c);
			if (v.createdAt < cutoff) anchor = c;
		}
		if (unfinished) {
			held.add(epoch);
			ops.partial = true;
		}
		const counts = new Map<number, number>();
		for (const c of found) counts.set(c.id, (counts.get(c.id) ?? 0) + c.files.length);
		plans.push({
			epoch,
			found,
			gone: unfinished ? [] : gone,
			anchor,
			valid,
			counts,
			total: objects.length,
			dropAll,
		});
	}
	// Cached results of objects no longer listed are dropped, so the cache stays small.
	for (const k of Object.keys(cache.ok)) if (!manifestKeys.has(k)) delete cache.ok[k];
	for (const k of Object.keys(cache.bad)) if (!manifestKeys.has(k)) delete cache.bad[k];
	const loadingKey = cache.loading?.split("|")[0];
	if (cache.loading !== null && !(loadingKey && manifestKeys.has(loadingKey)))
		endLoad({ key: hmacKey, unsignedOk: () => false, ctx, known, cache });
	ctx?.setState(VERIFIED_KEY, JSON.stringify(cache));

	// Validation: every listing a delete rests on is made, and checked, before the first delete.
	/** Checkpoints to delete, oldest first within each epoch. */
	const doomed: Found[] = [];
	/** R2 calls the planned deletes take. */
	let planned = 0;
	const room = () => budget - ops.n - planned;
	/** Epochs whose valid checkpoints were listed afresh unchanged: their journal may go. */
	const confirmed = new Set<string>();
	const retained = new Map<string, number[]>();
	/** Validates one epoch's plan; returns the checkpoints of it that go. */
	const validate = async (p: EpochPlan): Promise<Set<Found>> => {
		const going = new Set<Found>();
		if (held.has(p.epoch)) return going;
		const kept = p.found.filter((c) => !p.gone.includes(c)).map((c) => c.id);
		const oldestKept = kept.length ? Math.min(...kept) : Number.POSITIVE_INFINITY;
		const confirm =
			p.valid.length > 0 &&
			(p.epoch === currentEpoch ||
				inv.journals(p.epoch, "", oldestKept, Number.POSITIVE_INFINITY, 1).length > 0);
		const gone = [...p.gone].reverse();
		const required = [
			...(p.anchor ? [p.anchor.id] : []),
			...(confirm ? p.valid.map((c) => c.id) : []),
		];
		if (!gone.length && !confirm) return going;
		// As many of the oldest as the budget can list afresh and still delete.
		let take = gone.length;
		let fresh: Fresh | null = null;
		for (; take >= 0; take--) {
			const ids = [...new Set([...required, ...gone.slice(0, take).map((c) => c.id)])];
			if (!ids.length) break;
			const dels = gone.slice(0, take).reduce((n, c) => n + deleteCalls(c.files.length), 0);
			if (room() < dels) continue;
			fresh = await listFresh(bucket, p.epoch, ids, p.counts, p.total, ops, room() - dels);
			if (fresh) break;
		}
		if (take < gone.length) ops.partial = true;
		if (!fresh) {
			held.add(p.epoch);
			return going;
		}
		const block = () => {
			stale = true;
			held.add(p.epoch);
		};
		if (p.anchor && !unchanged(fresh, p.anchor)) {
			block();
			return going;
		}
		// A write the pass didn't list at an id it lists afresh (one published again), or, in an
		// epoch dropped whole, any id it didn't list (a writer still at work): decide again.
		const listed = (id: number, gen: string) => p.found.some((c) => c.id === id && c.gen === gen);
		const republished = [...p.counts.keys()].some((id) =>
			fresh.groups(id)?.some((g) => !listed(id, g.gen)),
		);
		const revived = p.dropAll && [...fresh.ids].some((id) => !p.counts.has(id));
		if (republished || revived) {
			block();
			return going;
		}
		// Staged: nothing of the epoch goes unless every check of it passes.
		for (const c of gone.slice(0, take)) {
			if (!unchanged(fresh, c)) {
				block();
				going.clear();
				return going;
			}
			going.add(c);
		}
		if (confirm) {
			const left = p.found.filter((c) => !going.has(c)).map((c) => c.id);
			const floor = Math.min(...left);
			const intact = p.valid.every((c) => unchanged(fresh, c));
			// A checkpoint below the oldest kept that the listing lacks may need the journal.
			const unknown = [...fresh.ids].some((id) => id < floor && !p.counts.has(id));
			if (!intact || unknown) {
				block();
				going.clear();
				return going;
			}
			confirmed.add(p.epoch);
		}
		for (const c of going) {
			doomed.push(c);
			planned += deleteCalls(c.files.length);
		}
		return going;
	};
	for (const p of plans) {
		const going = await validate(p);
		const left = p.found.filter((c) => !going.has(c)).map((c) => c.id);
		if (left.length) retained.set(p.epoch, left);
	}
	const otherLive = new Set([...retained.keys()].filter((e) => e !== currentEpoch));
	// Releasing a floor: R2 must have no epoch the listing lacks (a restore published since).
	if (confirmed.has(currentEpoch) && !ops.partial && !stale && otherLive.size === 0) {
		if (room() < ROOTS.length) ops.partial = true;
		else {
			const listedEpochs = new Set([...ckptEpochs, ...journalEpochs]);
			for (const root of ROOTS)
				for (const pre of (await listAfresh(bucket, root, ops, "/")).prefixes) {
					const e = epochOf(pre, root);
					if (e !== null && e !== currentEpoch && !listedEpochs.has(e)) otherLive.add(e);
				}
		}
	}

	// Deletes, oldest first, so a pass cut short by the budget deletes what is least useful.
	let deletedCheckpoints = 0;
	for (const c of doomed) {
		if (
			await deleteKeys(
				bucket,
				c.files.map((f) => f.key),
				ops,
				inv,
			)
		)
			deletedCheckpoints++;
		if (c.manifest) {
			delete cache.ok[c.manifest.key];
			delete cache.bad[c.manifest.key];
		}
	}
	ctx?.setState(VERIFIED_KEY, JSON.stringify(cache));

	let deletedJournals = 0;
	for (const epoch of journalEpochs) {
		if (held.has(epoch)) continue;
		const any = retained.get(epoch);
		// The current epoch's journal is never pruned before it has a checkpoint to start from.
		if (!any && epoch === currentEpoch) continue;
		let to = Number.POSITIVE_INFINITY;
		let before = Number.POSITIVE_INFINITY;
		if (any) {
			// With a usable checkpoint listed afresh, files every kept checkpoint covers go: up to
			// the oldest kept, whether or not it verified (the floor blob GC uses).
			if (!confirmed.has(epoch)) continue;
			to = Math.min(...any);
		} else {
			// With no checkpoint at all they can't be replayed onto anything: they go once old.
			before = cutoff;
		}
		let after = "";
		for (;;) {
			const batch = inv.journals(epoch, after, to, before, 1000);
			if (!batch.length) break;
			if (
				!(await deleteKeys(
					bucket,
					batch.map((f) => f.key),
					ops,
					inv,
				))
			)
				break;
			deletedJournals += batch.length;
			after = (batch[batch.length - 1] as Listed).key;
		}
		// Recent journal files of an epoch without a checkpoint: a restore may still be starting.
		if (!any && epoch !== currentEpoch && inv.journalSince(epoch, cutoff)) otherLive.add(epoch);
	}
	if (stale) {
		ops.partial = true;
		if (ctx) dropListing(ctx);
	}

	const current = retained.get(currentEpoch);
	return {
		// An unfinished pass deletes no blobs: run again first. Every checkpoint still in R2 counts,
		// whether verified or not.
		floor: current && confirmed.has(currentEpoch) && !ops.partial ? Math.min(...current) : null,
		otherEpochs: otherLive.size > 0,
		deletedCheckpoints,
		deletedJournals,
		ops: ops.n,
		partial: ops.partial,
	};
}

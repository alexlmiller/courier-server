// SPDX-License-Identifier: AGPL-3.0-only
// Blob GC: a daily `gc` job on the live object. It expires uploads, compacts
// the change log and the audit log, prunes backups to 35 days, then deletes R2 objects that no row
// has named for 35 days and that no retained checkpoint can name.
import {
	floorHolds,
	pruneBackups,
	RETENTION_MS,
	type RetentionContext,
	type RetentionResult,
} from "../backup/retention";
import { deleteObject } from "../jmap/objects";
import { expireJunk } from "../jmap/spam";
import { TRACKING_RETENTION_MS } from "../tracking";
import { SIGNAL_KEEP_MS, sweepIgnored } from "../triage/signals";
import { MAX_REPORTS, pruneRetiredModels, SHADOW_KEEP_MS } from "../triage/train";
import { beginDelete, blobKey, splitPartBlobId } from "./blobs";
import { pruneSpamTokens } from "./spam-bayes";
import type { Store } from "./store";

/** Uploads no object took up are dropped after a day (RFC 8620 section 6.1 allows one hour). */
export const UPLOAD_TTL_MS = 86_400_000;
const BATCH = 200;
export const MAX_CORRECTIONS = 50_000;
const AGAIN_MS = 60_000;
const DAILY_MS = 86_400_000;
/** Wall time one run may spend on candidates before it hands over to a continuation. */
const TIME_BUDGET_MS = 20_000;
/** R2 calls one run may make (pruning plus candidates), well under the subrequest limit. */
const R2_BUDGET = 450;
/** Change-log rows older than this are compacted. */
export const CHANGES_KEEP_MS = 30 * DAILY_MS;
/** Agent audit entries are kept this long (docs/extensions/audit.md). */
export const AUDIT_KEEP_MS = 365 * DAILY_MS;
const COMPACT_ROWS = 50_000;
const AUDIT_BATCH = 1000;

export interface GcResult {
	expiredUploads: number;
	expiredEvents: number;
	expiredAudit: number;
	expiredJunk: number;
	compactedTo: number;
	retention: RetentionResult;
	deleted: string[];
	kept: number;
	more: boolean;
}

interface Candidate extends Record<string, string | number> {
	blob_id: string;
	since: number;
	jid: number;
}

export function referenced(store: Store, blobId: string): boolean {
	return !!(
		store.one("SELECT 1 AS x FROM email WHERE blob_id = ? LIMIT 1", blobId) ??
		// An email imported before parts were copied may still name a part of this blob.
		store.one(
			"SELECT 1 AS x FROM email WHERE blob_id >= ? AND blob_id < ? LIMIT 1",
			`${blobId}_`,
			`${blobId}\``,
		) ??
		store.one("SELECT 1 AS x FROM outbox WHERE blob_id = ? LIMIT 1", blobId) ??
		// A submission snapshot of such an email names a part of this blob too.
		store.one(
			"SELECT 1 AS x FROM outbox WHERE blob_id >= ? AND blob_id < ? LIMIT 1",
			`${blobId}_`,
			`${blobId}\``,
		) ??
		store.one("SELECT 1 AS x FROM upload WHERE blob_id = ?", blobId)
	);
}

/**
 * Records `blobId` as a candidate removed at `since` and journal id `jid`, keeping the later of
 * those and any earlier record, so a candidate never becomes due before its latest removal.
 */
function bumpCandidate(store: Store, blobId: string, since: number, jid: number): void {
	store.run(
		`INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, ?)
		 ON CONFLICT (blob_id) DO UPDATE SET since = MAX(since, excluded.since), jid = MAX(jid, excluded.jid)`,
		blobId,
		since,
		jid,
	);
}

/**
 * A part of this message stopped being named later than the message did: a checkpoint up to that
 * removal still names the part, so the message takes the latest `since` and `jid` of its part
 * rows, which go. True when there were any.
 */
function foldParts(store: Store, blobId: string): boolean {
	return store.tx(() => {
		const part = store.one<{ since: number | null; jid: number | null }>(
			"SELECT MAX(since) AS since, MAX(jid) AS jid FROM gc_candidate WHERE blob_id >= ? AND blob_id < ?",
			`${blobId}_`,
			`${blobId}\``,
		);
		if (part?.since == null || part.jid == null) return false;
		bumpCandidate(store, blobId, part.since, part.jid);
		store.run(
			"DELETE FROM gc_candidate WHERE blob_id >= ? AND blob_id < ?",
			`${blobId}_`,
			`${blobId}\``,
		);
		return true;
	});
}

/** Whether `blobId` still has a candidate row and `due` holds for its current values. */
function current(
	store: Store,
	blobId: string,
	due: (since: number, jid: number) => boolean,
): boolean {
	const row = store.one<{ since: number; jid: number }>(
		"SELECT since, jid FROM gc_candidate WHERE blob_id = ?",
		blobId,
	);
	return !!row && due(row.since, row.jid);
}

/** A raw message stays while its shadow forward may still need recovering from it. */
function forwardOpen(store: Store, blobId: string): boolean {
	if (!blobId.startsWith("r")) return false;
	return !!store.one(
		`SELECT 1 AS x FROM receipt WHERE id = ? AND (forward_state = 'pending'
			OR (forward_state IN ('failed', 'unknown') AND forward_resolved_at IS NULL))`,
		blobId.slice(1).toUpperCase(),
	);
}

/** A continuation run reuses the first run's retention answer instead of listing R2 again. */
export interface GcContinuation {
	floor: number;
}

/**
 * Drops change-log rows older than CHANGES_KEEP_MS and records the new floor in
 * `meta.compacted_seq`. The log has no timestamps, so each run records `[time, last seq]` in
 * `meta.changes_marks` and compacts up to the newest mark older than the window. The newest row
 * of each type stays, so an idle type's state stays valid (Store.changesLost()).
 */
export function compactChanges(store: Store, now: number): number {
	const marks = JSON.parse(store.meta("changes_marks") ?? "[]") as [number, number][];
	const last = marks.at(-1);
	if (!last || now - last[0] >= DAILY_MS / 2) marks.push([now, store.lastSeq()]);
	const due = marks.filter(([t]) => t <= now - CHANGES_KEEP_MS).at(-1)?.[1] ?? 0;
	const kept = marks.filter(([t]) => t > now - CHANGES_KEEP_MS - 2 * DAILY_MS);
	const floor = store.minSeq();
	let to = floor;
	if (due > floor) {
		const oldest = store.one<{ s: number | null }>("SELECT MIN(seq) AS s FROM changes")?.s ?? due;
		to = Math.min(due, Math.max(floor, oldest) + COMPACT_ROWS);
	}
	store.tx(() => {
		if (to > floor) {
			store.run(
				"DELETE FROM changes WHERE seq <= ? AND seq NOT IN (SELECT MAX(seq) FROM changes GROUP BY type)",
				to,
			);
			store.setMeta("compacted_seq", String(to));
		}
		store.setMeta("changes_marks", JSON.stringify(kept));
	});
	return to;
}

/** Deletes agent audit entries older than AUDIT_KEEP_MS, a batch per run. */
export function expireAudit(store: Store, now: number): number {
	const old = store.all<{ id: string }>(
		"SELECT id FROM x_audit WHERE at < ? ORDER BY at LIMIT ?",
		now - AUDIT_KEEP_MS,
		AUDIT_BATCH,
	);
	if (!old.length) return 0;
	store.tx(() => {
		// One pass over x_audit_object, which is keyed by object, not by entry.
		store.run(
			"DELETE FROM x_audit_object WHERE audit_id IN (SELECT value FROM json_each(?))",
			JSON.stringify(old.map((o) => o.id)),
		);
		for (const { id } of old) {
			store.run("DELETE FROM x_audit WHERE id = ?", id);
			store.tombstone("AuditEntry", id, null, store.change("AuditEntry", id, "d"));
		}
	});
	return old.length;
}

export async function runGc(
	/** `hmacKey`: BACKUP_HMAC_KEY, so retention trusts only manifests a restore would accept. */
	deps: {
		store: Store;
		bucket: R2Bucket;
		epoch: string;
		hmacKey?: string | undefined;
		/** Schema and cache for checkpoint verification (src/backup/retention.ts). */
		retention?: RetentionContext;
	},
	now = Date.now(),
	continuation?: GcContinuation,
): Promise<GcResult> {
	const started = Date.now();
	const { store, bucket } = deps;
	const expired = store.all<{ blob_id: string }>(
		"SELECT blob_id FROM upload WHERE created_at < ? LIMIT 1000",
		now - UPLOAD_TTL_MS,
	);
	store.tx(() => {
		for (const u of expired) store.run("DELETE FROM upload WHERE blob_id = ?", u.blob_id);
	});

	// Tracking events are kept 180 days (docs/extensions/tracking.md).
	const oldEvents = store.all<{ id: string }>(
		"SELECT id FROM x_object WHERE type = 'TrackingEvent' AND created < ? LIMIT 1000",
		now - TRACKING_RETENTION_MS,
	);
	store.tx(() => {
		for (const e of oldEvents) deleteObject(store, "TrackingEvent", e.id);
	});

	// A destroyed (hidden) submission waits for its Sent copy job. A dead job keeps the row and its
	// snapshot blob for the operator to retry or discard (AccountDO sentCopyProblems). Once no job
	// is left, nothing will write the copy: drop the row, so it no longer pins the blob.
	store.tx(() => {
		const orphans = `SELECT id FROM outbox WHERE hidden = 1 AND NOT EXISTS (SELECT 1 FROM job
			WHERE kind = 'sentcopy' AND state IN ('pending', 'running', 'dead')
			AND json_extract(payload, '$.submissionId') = outbox.id)`;
		store.run(`DELETE FROM recipient_status WHERE submission_id IN (${orphans})`);
		store.run(`DELETE FROM outbox WHERE id IN (${orphans})`);
	});

	store.run("DELETE FROM triage_review WHERE day < ?", Math.floor(now / 86_400_000) - 90);

	// Triage corrections keep the newest MAX_CORRECTIONS (training needs recent labels only).
	const edge = store.one<{ at: number }>(
		"SELECT at FROM triage_correction ORDER BY at DESC LIMIT 1 OFFSET ?",
		MAX_CORRECTIONS,
	);
	if (edge) store.run("DELETE FROM triage_correction WHERE at <= ?", edge.at);
	const spamEdge = store.one<{ at: number }>(
		"SELECT at FROM spam_correction ORDER BY at DESC LIMIT 1 OFFSET ?",
		MAX_CORRECTIONS,
	);
	if (spamEdge) store.run("DELETE FROM spam_correction WHERE at <= ?", spamEdge.at);

	// Junk retention (docs/extensions/spam.md "Retention"), once a day.
	const expiredJunk = continuation ? 0 : expireJunk(store, now);
	if (!continuation) pruneSpamTokens(store);

	// Triage signals older than 365 days are pruned; write `ignored` for 7d-unseen mail that left Inbox.
	if (!continuation) {
		store.run("DELETE FROM triage_signal WHERE at < ?", now - SIGNAL_KEEP_MS);
		store.run("DELETE FROM triage_shadow WHERE created_at < ?", now - SHADOW_KEEP_MS);
		pruneRetiredModels(store);
		const oldReports = store.all<{ id: string }>(
			"SELECT id FROM x_object WHERE type = 'TriageReport' ORDER BY created DESC, id DESC LIMIT 100 OFFSET ?",
			MAX_REPORTS,
		);
		if (oldReports.length) {
			store.tx(() => {
				for (const r of oldReports) deleteObject(store, "TriageReport", r.id);
			});
		}
		sweepIgnored(store, now);
	}

	const expiredAudit = continuation ? 0 : expireAudit(store, now);
	const compactedTo = continuation ? store.minSeq() : compactChanges(store, now);

	// A continuation reuses the first run's floor only while R2 still shows what it rested on: a
	// restore epoch or a checkpoint below the floor published since may name any candidate.
	const holds = continuation ? await floorHolds(bucket, deps.epoch, continuation.floor) : null;
	const retention: RetentionResult =
		continuation && holds
			? {
					floor: holds.ok ? continuation.floor : null,
					otherEpochs: !holds.ok,
					deletedCheckpoints: 0,
					deletedJournals: 0,
					ops: holds.ops,
					partial: false,
				}
			: await pruneBackups(bucket, deps.epoch, now, undefined, deps.hmacKey, deps.retention);
	let ops = retention.ops;
	const deleted: string[] = [];
	let kept = 0;
	let candidates: Candidate[] = [];
	// Until every retained checkpoint is of this epoch and starts after the delete, an old
	// checkpoint may still name the blob.
	if (retention.floor !== null && !retention.otherEpochs) {
		candidates = store.all<Candidate>(
			"SELECT blob_id, since, jid FROM gc_candidate WHERE since <= ? AND jid < ? ORDER BY since LIMIT ?",
			now - RETENTION_MS,
			retention.floor,
			BATCH,
		);
	}
	let budgetHit = false;
	const floor = retention.floor ?? 0;
	/** Whether a candidate row's latest removal is out of every retained checkpoint's reach. */
	const due = (since: number, jid: number) => since <= now - RETENTION_MS && jid < floor;
	for (const listed of candidates) {
		if (Date.now() - started > TIME_BUDGET_MS || ops + 2 > R2_BUDGET) {
			budgetHit = true;
			break;
		}
		// The batch was read before earlier candidates awaited R2, and a delete meanwhile may have
		// moved this row's removal later: read it again, and use only what is current.
		const c = store.one<Candidate>(
			"SELECT blob_id, since, jid FROM gc_candidate WHERE blob_id = ?",
			listed.blob_id,
		);
		if (!c) continue;
		if (!due(c.since, c.jid)) {
			kept++;
			continue;
		}
		const key = blobKey(c.blob_id);
		if (!key || referenced(store, c.blob_id)) {
			// A part id (a legacy email or submission named one) stops naming its message when the
			// row goes: the message becomes the candidate, named until the same time. Read and
			// consumed in one transaction, so the message takes the part's latest removal.
			const base = key ? null : splitPartBlobId(c.blob_id)?.base;
			store.tx(() => {
				const cur = store.one<Candidate>(
					"SELECT blob_id, since, jid FROM gc_candidate WHERE blob_id = ?",
					c.blob_id,
				);
				if (!cur) return;
				if (base && blobKey(base)) bumpCandidate(store, base, cur.since, cur.jid);
				store.run("DELETE FROM gc_candidate WHERE blob_id = ?", c.blob_id);
			});
			continue;
		}
		if (foldParts(store, c.blob_id) && !current(store, c.blob_id, due)) {
			kept++;
			continue;
		}
		if (forwardOpen(store, c.blob_id)) {
			// Looked at again in a day, so a kept row never fills every batch.
			store.run(
				"UPDATE gc_candidate SET since = ? WHERE blob_id = ?",
				now - RETENTION_MS + DAILY_MS,
				c.blob_id,
			);
			kept++;
			continue;
		}
		// From here until the delete ends, a write of this key in this object waits, and an upload
		// registering it waits (AccountDO.registerUpload) before the Worker writes the bytes.
		const release = beginDelete(key);
		if (!release) {
			kept++;
			continue;
		}
		try {
			ops++;
			const head = await bucket.head(key);
			// Written again since (content-addressed blobs are rewritten by a new upload): wait again.
			if (head && head.uploaded.getTime() > now - RETENTION_MS) {
				store.run("UPDATE gc_candidate SET since = ? WHERE blob_id = ?", now, c.blob_id);
				kept++;
				continue;
			}
			// Rows may have changed while R2 answered.
			if (referenced(store, c.blob_id)) {
				store.run("DELETE FROM gc_candidate WHERE blob_id = ?", c.blob_id);
				continue;
			}
			// So may the removal of the message or of a part of it: a later one waits again.
			foldParts(store, c.blob_id);
			if (!current(store, c.blob_id, due)) {
				kept++;
				continue;
			}
			if (head) {
				ops++;
				await bucket.delete(key);
			}
			store.run("DELETE FROM gc_candidate WHERE blob_id = ?", c.blob_id);
			if (head) deleted.push(c.blob_id);
		} finally {
			release();
		}
	}
	// Every kept row moved out of the window, so a full batch means more rows are due.
	const more = budgetHit || candidates.length === BATCH;
	if (retention.partial)
		// Pruning ran out of budget: prune again (listing afresh) before any blob is deleted.
		store.enqueueJob("gc", now + AGAIN_MS);
	else if (more && retention.floor !== null)
		store.enqueueJob("gc", now + AGAIN_MS, { floor: retention.floor } satisfies GcContinuation);
	else store.enqueueJob("gc", now + DAILY_MS);
	return {
		expiredUploads: expired.length,
		expiredEvents: oldEvents.length,
		expiredAudit,
		expiredJunk,
		compactedTo,
		retention,
		deleted,
		kept,
		more,
	};
}

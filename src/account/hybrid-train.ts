// SPDX-License-Identifier: AGPL-3.0-only
// Rebuild a bounded snapshot from this AccountDO's evidence. No body fetches or hosted inference.
import type { ParsedEmail } from "../mailcore";
import { buildProfile, HYBRID_META, hybridEnabled, mailSignals, type Sample } from "./hybrid";
import { HYBRID_MAX_ROWS } from "./hybrid-fit";
import { authenticatedFrom, singleFrom } from "./spam";
import type { Store } from "./store";

const LAST_FIT = `${HYBRID_META}_at`;
const DAY = 86_400_000;
const JOB = "spam-train";

/** Clear all derived state in the transaction that removes a Gmail source. */
export function invalidateSpamProfile(store: Store): void {
	store.run("DELETE FROM meta WHERE key IN (?, ?)", HYBRID_META, LAST_FIT);
}

export function queueSpamTraining(store: Store, now: number): void {
	const last = Number(store.meta(LAST_FIT) ?? 0);
	if (last && last <= now && now - last < DAY) return;
	if (!hybridEnabled(store)) return;
	if (
		!store.one("SELECT 1 FROM job WHERE kind = ? AND state IN ('pending', 'running') LIMIT 1", JOB)
	)
		store.enqueueJob(JOB, now);
}

type Candidate = {
	id: string;
	thread_id: string;
	receipt_id: string | null;
	imported_by: string | null;
	correction: string | null;
	read: number;
	starred: number;
	flagged: number;
	trash: number;
	junk: number;
	providerJunk: number | null;
	providerStar: number | null;
	providerTrash: number | null;
	providerSent: number | null;
};

// Limit the indexed mail scan before reading metadata. Include recent corrections
// to older messages too. Group corrections by email so reversals replace labels.
const CANDIDATES = `SELECT * FROM (
WITH recent AS (
 SELECT id FROM email WHERE received_at <= ? ORDER BY received_at DESC, id DESC LIMIT 2048
), corrections AS (
 SELECT email_id,verdict,actor,id FROM spam_correction ORDER BY id DESC LIMIT 2048
), latest AS (
 SELECT email_id, MAX(id) AS id FROM corrections GROUP BY email_id
), ids AS (
 SELECT id FROM recent UNION SELECT email_id FROM latest
)
SELECT e.id,e.thread_id,e.receipt_id,e.imported_by,c.verdict AS correction,
 COALESCE(c.at,e.received_at) AS evidence_at,
 (EXISTS(SELECT 1 FROM shared_email_state s WHERE s.email_id=e.id AND s.opened=1)
 OR EXISTS(SELECT 1 FROM triage_signal t WHERE t.email_id=e.id AND t.kind IN ('seen','replied')
        AND t.actor IS NOT NULL AND t.actor NOT LIKE 'agent:%')) AS read,
 EXISTS(SELECT 1 FROM email_keyword k WHERE k.email_id=e.id AND k.keyword='$flagged') AS flagged,
 EXISTS(SELECT 1 FROM triage_signal t WHERE t.email_id=e.id AND t.kind='flagged'
        AND t.actor IS NOT NULL AND t.actor NOT LIKE 'agent:%') AS starred,
 EXISTS(SELECT 1 FROM email_mailbox m JOIN mailbox b ON b.id=m.mailbox_id
        WHERE m.email_id=e.id AND b.role='trash') AS trash,
 (EXISTS(SELECT 1 FROM email_keyword k WHERE k.email_id=e.id AND k.keyword='$junk')
 OR EXISTS(SELECT 1 FROM email_mailbox m JOIN mailbox b ON b.id=m.mailbox_id
        WHERE m.email_id=e.id AND b.role='junk')) AS junk,
 CASE WHEN g.email_id IS NOT NULL THEN EXISTS(SELECT 1 FROM json_each(g.labels) WHERE value='SPAM') END AS providerJunk,
 CASE WHEN g.email_id IS NOT NULL THEN EXISTS(SELECT 1 FROM json_each(g.labels) WHERE value='STARRED') END AS providerStar,
 CASE WHEN g.email_id IS NOT NULL THEN EXISTS(SELECT 1 FROM json_each(g.labels) WHERE value='TRASH') END AS providerTrash,
 CASE WHEN g.email_id IS NOT NULL THEN EXISTS(SELECT 1 FROM json_each(g.labels) WHERE value IN ('DRAFT','SENT')) END AS providerSent
FROM ids JOIN email e ON e.id=ids.id
LEFT JOIN latest l ON l.email_id=e.id LEFT JOIN spam_correction c ON c.id=l.id
LEFT JOIN gmail_item g ON g.email_id=e.id AND e.imported_by='google' AND e.receipt_id IS NULL
 AND g.status IN ('imported','local-edits') AND EXISTS(
 SELECT 1 FROM gmail_source s WHERE s.id=g.source AND s.status NOT IN ('purging','unlinked'))
WHERE e.duplicate_of IS NULL AND e.received_at<=?
 AND (c.id IS NULL OR (c.actor IS NOT NULL AND c.actor NOT LIKE 'agent:%'))
 AND (e.receipt_id IS NOT NULL OR e.imported_by='owner' OR g.email_id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM email_keyword k WHERE k.email_id=e.id AND k.keyword='$draft')
 AND NOT EXISTS(SELECT 1 FROM email_mailbox m JOIN mailbox b ON b.id=m.mailbox_id
      WHERE m.email_id=e.id AND b.role IN ('sent','drafts'))
) ORDER BY evidence_at DESC, id DESC`;

function starred(row: Candidate) {
	return !!row.flagged && !!(row.starred || row.providerStar);
}

function label(row: Candidate): boolean | null {
	if (row.providerSent) return null;
	if (row.correction) return row.correction === "junk";
	// Gmail's SPAM label is independent of TRASH. Preserve both classes of
	// provider-labelled mail, but never count disposal itself as a label.
	if (row.providerJunk) return true;
	if (row.junk) return null;
	if (row.read || starred(row)) return false;
	if (row.providerJunk === 0) return false;
	return null;
}

export function trainingSamples(store: Store, now: number): Sample[] {
	const samples: Sample[] = [];
	const ids = new Set<string>();
	const seen = new Set<string>();
	for (const row of store.all<Candidate>(CANDIDATES, now, now)) {
		const junk = label(row);
		if (junk === null || ids.has(row.id)) continue;
		ids.add(row.id);
		// Avoid loading hundreds of potentially large parsed messages at once.
		const raw = store.one<{ parsed: string }>(
			"SELECT parsed FROM email WHERE id=? AND length(CAST(parsed AS BLOB))<=131072",
			row.id,
		)?.parsed;
		if (!raw) continue;
		try {
			const parsed = JSON.parse(raw) as ParsedEmail;
			const origin = {
				noReceipt: row.receipt_id === null,
				ownerImport:
					row.receipt_id === null && (row.imported_by === "owner" || row.providerJunk !== null),
			};
			const auth = authenticatedFrom(parsed, origin);
			const sender = "address" in auth ? auth.address : null;
			const sig = JSON.stringify([
				parsed.from?.[0]?.email?.toLowerCase(),
				parsed.subject?.slice(0, 500),
				parsed.preview.slice(0, 170),
			]);
			if (seen.has(sig)) continue;
			const signals = mailSignals(parsed, origin);
			seen.add(sig);
			samples.push({
				signals,
				junk,
				thread: row.thread_id,
				sender,
				kept: !row.trash && !row.providerTrash,
				starred: starred(row),
			});
		} catch {
			// Unreadable legacy parses do not block other training examples.
			continue;
		}
		if (samples.length >= HYBRID_MAX_ROWS) break;
	}
	return samples.reverse();
}

export function trainSpam(store: Store, now = Date.now()): void {
	if (!hybridEnabled(store)) return;
	const profile = buildProfile(trainingSamples(store, now));
	const sent = gmailRecipients(store, now);
	profile.protectedSenders = [...new Set([...sent, ...profile.protectedSenders])].slice(
		0,
		HYBRID_MAX_ROWS,
	);
	profile.repeatedJunk = profile.repeatedJunk.filter((sender) => !sent.has(sender));
	const encoded = JSON.stringify(profile);
	store.tx(() => {
		if (store.meta(HYBRID_META) !== encoded) store.setMeta(HYBRID_META, encoded);
		store.setMeta(LAST_FIT, String(now));
	});
}

// Only Gmail API Sent from the connected account itself. Never promote header
// claims or an imported address to a permanent contact or a domain-wide rule.
function gmailRecipients(store: Store, now: number): Set<string> {
	const recipients = new Set<string>();
	const rows = store.all<{ id: string; email: string }>(
		`
		SELECT e.id, s.email
		FROM (SELECT id, imported_by, receipt_id, duplicate_of, received_at FROM email
		      WHERE received_at<=? ORDER BY received_at DESC, id DESC LIMIT 2048) e
		JOIN gmail_item g ON g.email_id=e.id
		JOIN gmail_source s ON s.id=g.source
		WHERE e.imported_by='google' AND e.receipt_id IS NULL AND e.duplicate_of IS NULL
		  AND g.status IN ('imported','local-edits') AND s.status NOT IN ('purging','unlinked')
		  AND EXISTS (SELECT 1 FROM json_each(g.labels) WHERE value='SENT')
		  AND NOT EXISTS (SELECT 1 FROM json_each(g.labels) WHERE value IN ('SPAM','DRAFT'))
		ORDER BY e.received_at DESC, e.id DESC LIMIT 256`,
		now,
	);
	for (const row of rows) {
		const raw = store.one<{ parsed: string }>(
			"SELECT parsed FROM email WHERE id=? AND length(CAST(parsed AS BLOB))<=131072",
			row.id,
		)?.parsed;
		if (!raw) continue;
		try {
			const parsed = JSON.parse(raw) as ParsedEmail;
			const self = row.email.toLowerCase();
			if (singleFrom(parsed) !== self) continue;
			for (const group of [parsed.to, parsed.cc, parsed.bcc]) {
				for (const entry of group ?? []) {
					const address = entry.email.toLowerCase();
					if (address !== self && address.includes("@") && address.length <= 320)
						recipients.add(address);
					if (recipients.size >= HYBRID_MAX_ROWS) return recipients;
				}
			}
		} catch {}
	}
	return recipients;
}

import { GOOGLE_MIGRATION } from "../google/schema";

/**
 * Ordered, append-only schema migrations for the AccountDO SQLite database.
 * Never edit a released entry; add a new one. See docs/PLAN.md, "Data model".
 */
export const MIGRATIONS: readonly string[] = [
	// 1: bookkeeping only.
	`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`,

	// 2: the phase 1 mail model.
	`
	CREATE TABLE changes (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		type TEXT NOT NULL,
		id TEXT NOT NULL,
		op TEXT NOT NULL CHECK (op IN ('c', 'u', 'd'))
	) STRICT;
	CREATE INDEX changes_type_seq ON changes (type, seq);

	CREATE TABLE receipt (
		id TEXT PRIMARY KEY,
		received_at INTEGER NOT NULL,
		mail_from TEXT NOT NULL,
		rcpt_to TEXT NOT NULL,
		source TEXT NOT NULL,
		size INTEGER NOT NULL,
		sha256 TEXT NOT NULL,
		auth_results TEXT,
		status TEXT NOT NULL CHECK (status IN ('received', 'processing', 'stored', 'rejected', 'failed')),
		forward_to TEXT,
		forward_state TEXT CHECK (forward_state IN ('pending', 'accepted', 'failed', 'unknown')),
		email_id TEXT,
		error TEXT,
		updated_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX receipt_status ON receipt (status, received_at);

	CREATE TABLE mailbox (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		parent_id TEXT,
		role TEXT UNIQUE,
		sort_order INTEGER NOT NULL DEFAULT 0,
		is_subscribed INTEGER NOT NULL DEFAULT 1
	) STRICT;

	CREATE TABLE thread (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT;
	CREATE TABLE thread_key (key TEXT PRIMARY KEY, thread_id TEXT NOT NULL) STRICT;

	CREATE TABLE email (
		id TEXT PRIMARY KEY,
		blob_id TEXT NOT NULL,
		receipt_id TEXT,
		thread_id TEXT NOT NULL,
		size INTEGER NOT NULL,
		received_at INTEGER NOT NULL,
		sent_at INTEGER,
		message_id TEXT,
		subject TEXT,
		from_addr TEXT,
		preview TEXT NOT NULL DEFAULT '',
		has_attachment INTEGER NOT NULL DEFAULT 0,
		parsed TEXT NOT NULL
	) STRICT;
	CREATE INDEX email_thread ON email (thread_id, received_at);
	CREATE INDEX email_received ON email (received_at);
	CREATE INDEX email_receipt ON email (receipt_id);

	CREATE TABLE email_mailbox (
		email_id TEXT NOT NULL,
		mailbox_id TEXT NOT NULL,
		PRIMARY KEY (email_id, mailbox_id)
	) STRICT, WITHOUT ROWID;
	CREATE INDEX email_mailbox_by_mailbox ON email_mailbox (mailbox_id);

	CREATE TABLE email_keyword (
		email_id TEXT NOT NULL,
		keyword TEXT NOT NULL,
		PRIMARY KEY (email_id, keyword)
	) STRICT, WITHOUT ROWID;
	CREATE INDEX email_keyword_by_keyword ON email_keyword (keyword);

	CREATE VIRTUAL TABLE email_fts USING fts5 (
		subject, addrs, body, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
	);

	CREATE TABLE tombstone (
		type TEXT NOT NULL,
		id TEXT NOT NULL,
		receipt_id TEXT,
		destroyed_at INTEGER NOT NULL,
		seq INTEGER NOT NULL,
		PRIMARY KEY (type, id)
	) STRICT;
	CREATE INDEX tombstone_receipt ON tombstone (receipt_id);

	CREATE TABLE upload (
		blob_id TEXT PRIMARY KEY,
		type TEXT NOT NULL,
		size INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;

	CREATE TABLE identity (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL DEFAULT '',
		email TEXT NOT NULL,
		reply_to TEXT,
		bcc TEXT,
		text_signature TEXT NOT NULL DEFAULT '',
		html_signature TEXT NOT NULL DEFAULT ''
	) STRICT;

	CREATE TABLE outbox (
		id TEXT PRIMARY KEY,
		email_id TEXT NOT NULL,
		identity_id TEXT NOT NULL,
		blob_id TEXT NOT NULL,
		envelope TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		send_at INTEGER NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'failed', 'unknown', 'canceled', 'held')),
		created_at INTEGER NOT NULL,
		cf_message_id TEXT,
		error TEXT,
		sent_copy_id TEXT
	) STRICT;

	CREATE TABLE send_attempt (
		id TEXT PRIMARY KEY,
		submission_id TEXT NOT NULL,
		started_at INTEGER NOT NULL,
		finished_at INTEGER,
		result TEXT,
		cf_message_id TEXT,
		error TEXT
	) STRICT;

	CREATE TABLE recipient_status (
		submission_id TEXT NOT NULL,
		rcpt TEXT NOT NULL,
		state TEXT NOT NULL,
		smtp_reply TEXT,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (submission_id, rcpt)
	) STRICT;

	CREATE TABLE job (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		kind TEXT NOT NULL,
		due_at INTEGER NOT NULL,
		payload TEXT NOT NULL DEFAULT '{}',
		state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'done', 'dead')),
		attempts INTEGER NOT NULL DEFAULT 0,
		last_error TEXT,
		lease_until INTEGER
	) STRICT;
	CREATE INDEX job_due ON job (state, due_at);

	CREATE TABLE x_thread_note (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		anchor_email_ids TEXT NOT NULL,
		body TEXT NOT NULL,
		created INTEGER NOT NULL,
		updated INTEGER NOT NULL
	) STRICT;
	CREATE INDEX x_thread_note_thread ON x_thread_note (thread_id);
	`,
	// 3: actors on the change log, and the agent audit log (docs/extensions/audit.md).
	`
	ALTER TABLE changes ADD COLUMN actor TEXT;

	CREATE TABLE x_audit (
		id TEXT PRIMARY KEY,
		at INTEGER NOT NULL,
		actor TEXT NOT NULL,
		client_name TEXT NOT NULL,
		tool TEXT NOT NULL,
		methods TEXT NOT NULL,
		changes TEXT NOT NULL,
		error TEXT
	) STRICT;
	CREATE INDEX x_audit_at ON x_audit (at);

	CREATE TABLE x_audit_object (
		audit_id TEXT NOT NULL,
		type TEXT NOT NULL,
		object_id TEXT NOT NULL,
		PRIMARY KEY (object_id, type, audit_id)
	) STRICT, WITHOUT ROWID;
	`,
	// 4: submission idempotency keys (docs/extensions/outbound.md).
	`
	ALTER TABLE outbox ADD COLUMN idempotency_key TEXT;
	CREATE UNIQUE INDEX outbox_idempotency_key ON outbox (idempotency_key) WHERE idempotency_key IS NOT NULL;
	`,
	// 5: generic extension objects (src/jmap/objects.ts): Setting, Snooze.
	`
	CREATE TABLE x_object (
		type TEXT NOT NULL,
		id TEXT NOT NULL,
		data TEXT NOT NULL,
		created INTEGER NOT NULL,
		updated INTEGER NOT NULL,
		PRIMARY KEY (type, id)
	) STRICT;
	`,
	// 6: statement journal and backup bookkeeping (ADR-0008, PLAN.md "Backup and restore").
	// Neither table is journaled or checkpointed.
	`
	CREATE TABLE journal (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		stmt TEXT NOT NULL,
		args TEXT NOT NULL
	) STRICT;
	CREATE TABLE backup_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
	`,
	// 7: duplicate grouping (docs/extensions/facts.md).
	`
	ALTER TABLE email ADD COLUMN dup_key TEXT;
	ALTER TABLE email ADD COLUMN duplicate_of TEXT;
	CREATE INDEX email_dup_key ON email (dup_key, received_at) WHERE dup_key IS NOT NULL;
	`,
	// 8: DAV collections and objects (src/dav/, README "Contacts (CardDAV)"). kind is
	// 'addressbook' now and 'calendar' later. seq is the change that last wrote the row.
	`
	CREATE TABLE dav_collection (
		id TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('addressbook', 'calendar')),
		slug TEXT NOT NULL,
		display_name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		color TEXT,
		seq INTEGER NOT NULL,
		UNIQUE (kind, slug)
	) STRICT;
	CREATE TABLE dav_object (
		id TEXT PRIMARY KEY,
		collection_id TEXT NOT NULL,
		name TEXT NOT NULL,
		uid TEXT NOT NULL,
		data TEXT NOT NULL,
		seq INTEGER NOT NULL,
		updated INTEGER NOT NULL,
		UNIQUE (collection_id, name),
		UNIQUE (collection_id, uid)
	) STRICT;
	CREATE INDEX dav_object_seq ON dav_object (collection_id, seq);
	CREATE TABLE dav_gone (
		collection_id TEXT NOT NULL,
		name TEXT NOT NULL,
		seq INTEGER NOT NULL,
		PRIMARY KEY (collection_id, name)
	) STRICT, WITHOUT ROWID;
	`,
	// 9: CalDAV (src/dav/handler.ts): component sets and time-range bounds.
	`
	ALTER TABLE dav_collection ADD COLUMN components TEXT;
	ALTER TABLE dav_object ADD COLUMN component TEXT;
	ALTER TABLE dav_object ADD COLUMN start_at INTEGER;
	ALTER TABLE dav_object ADD COLUMN end_at INTEGER;
	`,
	// 10: scheduling (src/dav/scheduling.ts, ADR-0013): every iTIP message sent or received.
	// direction 'out': pending -> queued (outbox row exists) | blocked (sending off) | failed.
	// direction 'in': applied | ignored, with the reason in detail.
	`
	CREATE TABLE itip_message (
		id TEXT PRIMARY KEY,
		direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
		method TEXT NOT NULL,
		uid TEXT NOT NULL,
		sender TEXT NOT NULL,
		recipients TEXT NOT NULL,
		summary TEXT NOT NULL DEFAULT '',
		partstat TEXT,
		ics TEXT NOT NULL,
		state TEXT NOT NULL,
		detail TEXT,
		email_id TEXT,
		submission_id TEXT,
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX itip_message_uid ON itip_message (uid, created_at);
	`,
	// 11: review fixes. Revoked OAuth grants, so open WebSockets stop with them; submission
	// idempotency keys that outlive the submission; journal transaction boundaries (tx_end 1 =
	// last statement of a transaction, NULL on older rows counts as 1); iTIP revision ordering.
	`
	CREATE TABLE revoked_grant (
		grant_id TEXT PRIMARY KEY,
		revoked_at INTEGER NOT NULL
	) STRICT;
	CREATE TABLE idempotency (
		key TEXT PRIMARY KEY,
		submission_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		send_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;
	INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at)
		SELECT idempotency_key, id, thread_id, send_at, created_at FROM outbox
		WHERE idempotency_key IS NOT NULL;
	ALTER TABLE journal ADD COLUMN tx_end INTEGER;
	CREATE INDEX email_received_id ON email (received_at, id);
	ALTER TABLE itip_message ADD COLUMN sequence INTEGER;
	ALTER TABLE itip_message ADD COLUMN dtstamp TEXT;
	`,
	// 12: every outbox row with a key lands in the ledger, however it was written: a submission,
	// a legacy checkpoint load or a replayed legacy journal. A later destroy can't remove it.
	// Rows written before the trigger are backfilled. Schema-11 journals also hold an explicit
	// ledger insert after the outbox insert: an identical row is skipped, a conflicting one fails.
	// itip_revision: the newest CANCEL or REPLY applied to each component (RECURRENCE-ID, "" for
	// the master), so a delayed message can't undo it.
	`
	INSERT OR IGNORE INTO idempotency (key, submission_id, thread_id, send_at, created_at)
		SELECT idempotency_key, id, thread_id, send_at, created_at FROM outbox
		WHERE idempotency_key IS NOT NULL;
	CREATE TRIGGER idempotency_replayed BEFORE INSERT ON idempotency
	WHEN EXISTS (
		SELECT 1 FROM idempotency WHERE key = NEW.key AND submission_id = NEW.submission_id
		AND thread_id = NEW.thread_id AND send_at = NEW.send_at AND created_at = NEW.created_at
	)
	BEGIN
		SELECT RAISE(IGNORE);
	END;
	CREATE TRIGGER outbox_idempotency AFTER INSERT ON outbox
	WHEN NEW.idempotency_key IS NOT NULL
	BEGIN
		INSERT OR IGNORE INTO idempotency (key, submission_id, thread_id, send_at, created_at)
		VALUES (NEW.idempotency_key, NEW.id, NEW.thread_id, NEW.send_at, NEW.created_at);
	END;
	CREATE TABLE itip_revision (
		uid TEXT NOT NULL,
		method TEXT NOT NULL CHECK (method IN ('CANCEL', 'REPLY')),
		sender TEXT NOT NULL,
		rid TEXT NOT NULL,
		sequence INTEGER NOT NULL,
		dtstamp TEXT NOT NULL,
		PRIMARY KEY (uid, method, sender, rid)
	) STRICT;
	`,
	// 13: job.done_at (alert bursts count by send time), indexes for thread deletes and the
	// contact check, and mailbox_thread: per mailbox and
	// thread, how many emails and unread emails, kept by triggers so Mailbox counts don't scan the
	// mailbox. It is derived: checkpoints leave it out and loading the tables rebuilds it.
	`
	ALTER TABLE job ADD COLUMN done_at INTEGER;
	CREATE INDEX thread_key_thread ON thread_key (thread_id);
	CREATE INDEX recipient_status_rcpt ON recipient_status (rcpt COLLATE NOCASE);
	CREATE TABLE mailbox_thread (
		mailbox_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		emails INTEGER NOT NULL,
		unread INTEGER NOT NULL,
		PRIMARY KEY (mailbox_id, thread_id)
	) STRICT, WITHOUT ROWID;
	INSERT INTO mailbox_thread (mailbox_id, thread_id, emails, unread)
		SELECT em.mailbox_id, e.thread_id, COUNT(*), SUM(k.email_id IS NULL)
		FROM email_mailbox em
		JOIN email e ON e.id = em.email_id
		LEFT JOIN email_keyword k ON k.email_id = em.email_id AND k.keyword = '$seen'
		GROUP BY em.mailbox_id, e.thread_id;
	CREATE TRIGGER mailbox_thread_add AFTER INSERT ON email_mailbox
	BEGIN
		INSERT INTO mailbox_thread (mailbox_id, thread_id, emails, unread)
			SELECT NEW.mailbox_id, e.thread_id, 1,
				NOT EXISTS (SELECT 1 FROM email_keyword WHERE email_id = NEW.email_id AND keyword = '$seen')
			FROM email e WHERE e.id = NEW.email_id
		ON CONFLICT (mailbox_id, thread_id) DO UPDATE
			SET emails = emails + 1, unread = unread + excluded.unread;
	END;
	CREATE TRIGGER mailbox_thread_remove AFTER DELETE ON email_mailbox
	BEGIN
		UPDATE mailbox_thread SET emails = emails - 1,
			unread = unread - NOT EXISTS (SELECT 1 FROM email_keyword WHERE email_id = OLD.email_id AND keyword = '$seen')
		WHERE mailbox_id = OLD.mailbox_id AND thread_id = (SELECT thread_id FROM email WHERE id = OLD.email_id);
		DELETE FROM mailbox_thread WHERE mailbox_id = OLD.mailbox_id
			AND thread_id = (SELECT thread_id FROM email WHERE id = OLD.email_id) AND emails <= 0;
	END;
	CREATE TRIGGER mailbox_thread_seen AFTER INSERT ON email_keyword WHEN NEW.keyword = '$seen'
	BEGIN
		UPDATE mailbox_thread SET unread = unread - 1
		WHERE thread_id = (SELECT thread_id FROM email WHERE id = NEW.email_id)
			AND mailbox_id IN (SELECT mailbox_id FROM email_mailbox WHERE email_id = NEW.email_id);
	END;
	CREATE TRIGGER mailbox_thread_unseen AFTER DELETE ON email_keyword WHEN OLD.keyword = '$seen'
	BEGIN
		UPDATE mailbox_thread SET unread = unread + 1
		WHERE thread_id = (SELECT thread_id FROM email WHERE id = OLD.email_id)
			AND mailbox_id IN (SELECT mailbox_id FROM email_mailbox WHERE email_id = OLD.email_id);
	END;
	`,
	// 14: shadow-forward alerting (PLAN.md "Shadow-forward states and alerting"): when the watchdog
	// alerted on a failed or unknown forward, and when the owner marked it resolved.
	`
	ALTER TABLE receipt ADD COLUMN forward_alerted_at INTEGER;
	ALTER TABLE receipt ADD COLUMN forward_resolved_at INTEGER;
	CREATE INDEX receipt_forward ON receipt (forward_state) WHERE forward_state IS NOT NULL;
	`,
	// 15: blob GC (PLAN.md "Blob GC"). Deleting a row that names a blob records the blob as a
	// candidate, with the time and the journal watermark of the delete. A later delete of the same
	// blob moves both forward. Neither journaled nor checkpointed: a restore starts with none.
	`
	CREATE INDEX email_blob ON email (blob_id);
	CREATE INDEX outbox_blob ON outbox (blob_id);
	CREATE TABLE gc_candidate (
		blob_id TEXT PRIMARY KEY,
		since INTEGER NOT NULL,
		jid INTEGER NOT NULL
	) STRICT;
	CREATE TRIGGER gc_email AFTER DELETE ON email
	BEGIN
		INSERT OR REPLACE INTO gc_candidate (blob_id, since, jid) VALUES (OLD.blob_id,
			CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
			COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'journal'), 0));
	END;
	CREATE TRIGGER gc_outbox AFTER DELETE ON outbox
	BEGIN
		INSERT OR REPLACE INTO gc_candidate (blob_id, since, jid) VALUES (OLD.blob_id,
			CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
			COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'journal'), 0));
	END;
	CREATE TRIGGER gc_upload AFTER DELETE ON upload
	BEGIN
		INSERT OR REPLACE INTO gc_candidate (blob_id, since, jid) VALUES (OLD.blob_id,
			CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
			COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'journal'), 0));
	END;
	`,
	// 16: triage in label-only mode (src/triage/, docs/extensions/triage.md). One row per
	// non-junk email with what the rules found; corrections are the training labels.
	`
	CREATE TABLE triage (
		email_id TEXT PRIMARY KEY,
		importance TEXT NOT NULL CHECK (importance IN ('high', 'normal', 'low')),
		reason TEXT NOT NULL,
		category TEXT NOT NULL,
		rollup_key TEXT,
		facts TEXT NOT NULL DEFAULT '[]',
		reply_ask TEXT,
		rules_version INTEGER NOT NULL
	) STRICT;
	CREATE INDEX triage_rollup ON triage (rollup_key) WHERE rollup_key IS NOT NULL;
	CREATE TABLE triage_correction (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		email_id TEXT NOT NULL,
		importance TEXT,
		corrected TEXT NOT NULL CHECK (corrected IN ('important', 'not-important', 'reply-done', 'reply-needed')),
		rules_version INTEGER,
		at INTEGER NOT NULL
	) STRICT;
	`,
	// 17: opt-in open tracking (ADR-0012, docs/extensions/tracking.md). Events are TrackingEvent
	// objects in x_object.
	`
	ALTER TABLE outbox ADD COLUMN track INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE outbox ADD COLUMN tracking_token TEXT;
	ALTER TABLE outbox ADD COLUMN tracking_state TEXT;
	ALTER TABLE outbox ADD COLUMN released_at INTEGER;
	CREATE UNIQUE INDEX outbox_tracking_token ON outbox (tracking_token) WHERE tracking_token IS NOT NULL;
	`,
	// 18: lookups by object property (findObjects) use these instead of scanning x_object, and a
	// triage correction records who made it.
	`
	CREATE INDEX x_object_thread ON x_object (type, json_extract(data, '$.threadId'));
	CREATE INDEX x_object_email ON x_object (type, json_extract(data, '$.emailId'));
	CREATE INDEX x_object_key ON x_object (type, json_extract(data, '$.key'));
	CREATE INDEX x_object_submission ON x_object (type, json_extract(data, '$.submissionId'));
	CREATE INDEX x_object_at ON x_object (type, json_extract(data, '$.at'));
	CREATE INDEX x_object_created ON x_object (type, created);
	ALTER TABLE triage_correction ADD COLUMN actor TEXT;
	CREATE INDEX triage_correction_at ON triage_correction (at);
	`,
	// 19: passkeys that approve sign-ins (src/passkeys.ts), and their one-time challenges.
	`
	CREATE TABLE passkey (
		id TEXT PRIMARY KEY,
		public_key TEXT NOT NULL,
		alg INTEGER NOT NULL,
		sign_count INTEGER NOT NULL DEFAULT 0,
		name TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		last_used_at INTEGER
	) STRICT;
	CREATE TABLE webauthn_challenge (
		challenge TEXT PRIMARY KEY,
		purpose TEXT NOT NULL,
		expires_at INTEGER NOT NULL
	) STRICT;
	`,
	// 20: a sign-in challenge is bound to its consent request (a digest of the consent handle),
	// and expired challenges are found by index.
	`
	ALTER TABLE webauthn_challenge ADD COLUMN consent TEXT;
	CREATE INDEX webauthn_challenge_expires ON webauthn_challenge (expires_at);
	`,
	// 21: the receipt sweeper gives up on a receipt after a few re-enqueues and alerts once
	// (AccountDO.tick()), and GC finds due candidates by index.
	`
	ALTER TABLE receipt ADD COLUMN sweeps INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE receipt ADD COLUMN swept_at INTEGER;
	ALTER TABLE receipt ADD COLUMN failed_alerted_at INTEGER;
	CREATE INDEX gc_candidate_since ON gc_candidate (since, jid);
	`,
	// 22: Email/query (src/jmap/mail.ts). email_fts gets one column per address header, so a
	// to/cc/bcc filter matches only that header; the reindex job refills it from the blobs, and
	// until it finishes, text filters miss mail it hasn't reached. The job isn't inserted here:
	// a migration's writes aren't journaled, so a job row would take an id no replica or restore
	// has. `reindex_pending` asks the live object to enqueue it through the journal (AccountDO
	// bootstrap()). Covering indexes let a receivedAt page and the collapseThreads first-in-thread
	// probe stop at the page; they replace the narrower received_at and thread indexes.
	// x_object_updated serves sorts by updated.
	`
	DROP TABLE email_fts;
	CREATE VIRTUAL TABLE email_fts USING fts5 (
		subject, body, from_addr, to_addr, cc_addr, bcc_addr,
		content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
	);
	INSERT OR REPLACE INTO backup_state (key, value)
		SELECT 'reindex_pending', '1' WHERE EXISTS (SELECT 1 FROM email);
	CREATE INDEX email_received_thread ON email (received_at, id, thread_id);
	CREATE INDEX email_thread_received ON email (thread_id, received_at, id);
	DROP INDEX email_received;
	DROP INDEX email_received_id;
	DROP INDEX email_thread;
	CREATE INDEX x_object_updated ON x_object (type, updated);
	`,
	// 23: a destroyed submission whose Sent copy is still pending stays, hidden, until the
	// sentcopy job has used it (src/account/outbound.ts runSentCopy).
	`
	ALTER TABLE outbox ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
	`,
	// 24: spam rules and learning (src/jmap/spam.ts, docs/extensions/spam.md). SpamRule objects are
	// found by sender; corrections are the future classifier's labels; junk_reason says why ingest
	// sent an email to Junk.
	`
	CREATE INDEX x_object_sender ON x_object (type, json_extract(data, '$.sender'));
	CREATE TABLE spam_correction (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		email_id TEXT NOT NULL,
		verdict TEXT NOT NULL CHECK (verdict IN ('junk', 'notjunk')),
		sender TEXT,
		actor TEXT,
		at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX spam_correction_at ON spam_correction (at);
	ALTER TABLE email ADD COLUMN junk_reason TEXT;
	`,
	// 25: intentionally empty; the slot keeps later version numbers stable.
	"",
	// 26: correspondents, the addresses a send was accepted for (src/account/outbound.ts), so a
	// contact (src/push/policy.ts isContact) outlives submission cleanup and a queued, canceled or
	// failed send makes nobody a contact. The backfill from accepted submissions isn't here: the
	// live object writes it through the journal (AccountDO bootstrap(), meta
	// `correspondents_backfilled`), so a replica or restore has the same rows.
	`
	CREATE TABLE IF NOT EXISTS correspondent (
		address TEXT PRIMARY KEY,
		first_at INTEGER NOT NULL,
		last_at INTEGER NOT NULL
	) STRICT;
	`,
	// 27: dav_object bounds carry the version of the time math that computed them
	// (src/dav/handler.ts BOUNDS_VERSION). Rows from before are recomputed by the `davbounds` job,
	// which the live object enqueues through the journal (AccountDO bootstrap,
	// `dav_bounds_pending`, or meta `dav_bounds_v` behind BOUNDS_VERSION), when there are calendar
	// rows; until then calendar queries don't trust their bounds.
	`
	ALTER TABLE dav_object ADD COLUMN bounds_v INTEGER NOT NULL DEFAULT 0;
	INSERT OR REPLACE INTO backup_state (key, value)
		SELECT 'dav_bounds_pending', '1' WHERE EXISTS (SELECT 1 FROM dav_object o
			JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar');
	`,
	// 28: backup retention keeps its R2 listing between passes (src/backup/retention.ts), so a
	// listing longer than one pass's budget continues where it stopped.
	`
	CREATE TABLE IF NOT EXISTS retention_listing (
		key TEXT PRIMARY KEY,
		etag TEXT NOT NULL,
		uploaded INTEGER NOT NULL
	) STRICT, WITHOUT ROWID;
	`,
	// 29: re-triage checks per-email importance corrections so the owner's correction wins.
	`
	CREATE INDEX triage_correction_email ON triage_correction (email_id);
	`,
	// 30: triage learning signals and category corrections (ADR-0011, docs/extensions/triage.md).
	`
	CREATE TABLE triage_signal (
		email_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		at INTEGER NOT NULL,
		actor TEXT,
		value TEXT
	) STRICT;
	CREATE INDEX triage_signal_email ON triage_signal (email_id);
	CREATE INDEX triage_signal_at ON triage_signal (at);

	CREATE TABLE triage_correction_v30 (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		email_id TEXT NOT NULL,
		importance TEXT,
		corrected TEXT NOT NULL CHECK (corrected IN ('important', 'not-important', 'reply-done', 'reply-needed', 'category', 'unsubscribed')),
		category TEXT,
		rules_version INTEGER,
		at INTEGER NOT NULL,
		actor TEXT
	) STRICT;
	INSERT INTO triage_correction_v30 (id, email_id, importance, corrected, rules_version, at, actor)
		SELECT id, email_id, importance, corrected, rules_version, at, actor FROM triage_correction;
	DROP TABLE triage_correction;
	ALTER TABLE triage_correction_v30 RENAME TO triage_correction;
	CREATE INDEX triage_correction_at ON triage_correction (at);
	CREATE INDEX triage_correction_email ON triage_correction (email_id);
	`,
	// 31: per-sender triage counters and suggestion dismissals (ADR-0011, docs/extensions/triage.md).
	`
	CREATE TABLE triage_sender (
		address TEXT PRIMARY KEY,
		received INTEGER NOT NULL DEFAULT 0,
		seen_fast INTEGER NOT NULL DEFAULT 0,
		trashed_unread INTEGER NOT NULL DEFAULT 0,
		replied INTEGER NOT NULL DEFAULT 0,
		corrected_to TEXT NOT NULL DEFAULT '{}',
		recent_emails TEXT NOT NULL DEFAULT '[]',
		dismissed TEXT NOT NULL DEFAULT '{}',
		last_replied_at INTEGER,
		last_important_at INTEGER
	) STRICT;
	`,
	// 32: on-server logistic models, shadow verdicts, training scratchpad, and model metadata on triage.
	`
	ALTER TABLE triage ADD COLUMN model_version INTEGER;
	ALTER TABLE triage ADD COLUMN model_prob REAL;

	CREATE TABLE triage_model (
		version INTEGER NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('importance', 'category')),
		weights BLOB NOT NULL,
		metrics TEXT NOT NULL DEFAULT '{}',
		state TEXT NOT NULL CHECK (state IN ('shadow', 'live', 'retired')),
		created_at INTEGER NOT NULL,
		PRIMARY KEY (version, kind)
	) STRICT;
	CREATE INDEX triage_model_state ON triage_model (state, kind);

	CREATE TABLE triage_shadow (
		email_id TEXT NOT NULL,
		model_version INTEGER NOT NULL,
		importance TEXT NOT NULL CHECK (importance IN ('high', 'normal', 'low')),
		category TEXT NOT NULL,
		imp_prob REAL,
		cat_prob REAL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (email_id, model_version)
	) STRICT;
	CREATE INDEX triage_shadow_version ON triage_shadow (model_version, created_at);

	CREATE TABLE triage_train_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		payload TEXT NOT NULL,
		imp_weights BLOB NOT NULL,
		cat_weights BLOB NOT NULL
	) STRICT;
	`,
	// 33: incremental Naive Bayes spam tokens (src/account/spam-bayes.ts).
	`
	CREATE TABLE spam_token (
		token TEXT PRIMARY KEY,
		junk INTEGER NOT NULL DEFAULT 0,
		ham INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX spam_token_updated ON spam_token (updated_at);
	`,
	// 34: CardDAV contact email index for isContact() (triage, spam protection, protected-class veto).
	`
	CREATE TABLE IF NOT EXISTS contact_email (
		dav_object_id TEXT NOT NULL,
		address TEXT NOT NULL,
		PRIMARY KEY (dav_object_id, address)
	) STRICT, WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS contact_email_addr ON contact_email (address);
	`,
	// 35: quantized Workers AI embeddings for semantic triage kNN (ADR-0011, src/triage/semantic.ts).
	`
	CREATE TABLE IF NOT EXISTS email_embedding (
		email_id TEXT PRIMARY KEY,
		model TEXT NOT NULL,
		dims INTEGER NOT NULL,
		vector BLOB NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX IF NOT EXISTS email_embedding_created ON email_embedding (created_at);
	`,
	// 36: per-device Cloudflare Access Service Token mapping for auto-provisioning and auto-revocation.
	`
	CREATE TABLE IF NOT EXISTS device_access_token (
		client_id TEXT PRIMARY KEY,
		token_id TEXT NOT NULL,
		access_client_id TEXT NOT NULL,
		device_name TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;
	`,
	// 37: the actor whose Email/import made an email (Authentication-Results of owner imports,
	// correspondents from imported Sent mail). Filled for older emails by AccountDO bootstrap.
	`
	ALTER TABLE email ADD COLUMN imported_by TEXT;
	`,
	// 38: guest messages a write holds (src/dav/hold.ts, docs/extensions/calendar.md "Guest
	// messages"). base is the event before the first held write, NULL when that write created it.
	`
	CREATE TABLE IF NOT EXISTS itip_hold (
		uid TEXT PRIMARY KEY,
		base TEXT,
		reply INTEGER NOT NULL DEFAULT 1,
		send_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;
	`,
	// 39: Email/query by Message-ID, which resolves an event's link to its mail.
	`
	CREATE INDEX IF NOT EXISTS email_message_id ON email (message_id);
	`,
	// 40: the next event alert of each calendar object (src/push/event.ts). start_at NULL: none
	// is due yet, and due_at is when the object is looked at again.
	`
	CREATE TABLE IF NOT EXISTS event_alert (
		object_id TEXT PRIMARY KEY,
		due_at INTEGER NOT NULL,
		start_at INTEGER,
		end_at INTEGER,
		rid INTEGER
	) STRICT;
	`,
	// 41: subscribed feeds (ADR-0016, src/dav/feed.ts). A collection with feed_id is filled by
	// its CalendarFeed and refuses content writes. feed_fetch holds what the fetch job needs and
	// clients never see: the sealed URL, the validators and the job generation.
	`
	ALTER TABLE dav_collection ADD COLUMN feed_id TEXT;
	ALTER TABLE dav_collection ADD COLUMN feed_alerts INTEGER NOT NULL DEFAULT 0;
	CREATE TABLE IF NOT EXISTS feed_fetch (
		feed_id TEXT PRIMARY KEY,
		sealed_url TEXT NOT NULL,
		etag TEXT,
		last_modified TEXT,
		gen INTEGER NOT NULL DEFAULT 0,
		wait_minutes INTEGER NOT NULL DEFAULT 0
	) STRICT;
	`,
	// 42: structured message grouping metadata on triage (message_type, subject_key, state)
	// for general split rollups (GitHub, Grafana, future Commerce/Travel extractors).
	`
	ALTER TABLE triage ADD COLUMN message_type TEXT;
	ALTER TABLE triage ADD COLUMN subject_key TEXT;
	ALTER TABLE triage ADD COLUMN state TEXT;
	`,
	// 43: server-native Google Calendar import and two-way sync (src/dav/google-sync.ts).
	`
	CREATE TABLE IF NOT EXISTS google_cal_sync (
		collection_id TEXT PRIMARY KEY,
		google_calendar_id TEXT NOT NULL UNIQUE,
		mode TEXT NOT NULL,
		interval_minutes INTEGER NOT NULL DEFAULT 5,
		sync_token TEXT,
		next_page_token TEXT,
		gen INTEGER NOT NULL DEFAULT 0,
		wait_minutes INTEGER NOT NULL DEFAULT 0,
		last_attempt_at INTEGER,
		last_success_at INTEGER,
		last_error TEXT,
		synced_count INTEGER NOT NULL DEFAULT 0,
		completed_at INTEGER
	) STRICT;
	CREATE TABLE IF NOT EXISTS google_cal_item (
		collection_id TEXT NOT NULL,
		uid TEXT NOT NULL,
		google_event_id TEXT NOT NULL,
		google_etag TEXT,
		last_pushed_seq INTEGER,
		PRIMARY KEY (collection_id, uid)
	) STRICT;
	CREATE INDEX IF NOT EXISTS google_cal_item_gid ON google_cal_item (collection_id, google_event_id);
	`,
	// 44: Google accounts connected from the admin page, and calendar sync rules (ADR-0017,
	// docs/extensions/calendar.md "Sync rules"). A mirror without account_id uses the
	// GOOGLE_CALENDAR_OAUTH secret.
	`
	CREATE TABLE cal_account (
		id TEXT PRIMARY KEY,
		email TEXT NOT NULL UNIQUE,
		state TEXT NOT NULL DEFAULT 'ok',
		last_error TEXT,
		created_at INTEGER NOT NULL,
		last_ok_at INTEGER
	) STRICT;
	CREATE TABLE cal_account_token (
		account_id TEXT PRIMARY KEY,
		sealed TEXT NOT NULL
	) STRICT;
	ALTER TABLE google_cal_sync ADD COLUMN account_id TEXT;
	CREATE TABLE cal_sync_rule (
		id TEXT PRIMARY KEY,
		source_id TEXT NOT NULL,
		dest_id TEXT NOT NULL,
		settings TEXT NOT NULL,
		state TEXT NOT NULL DEFAULT 'on',
		apply_due INTEGER,
		last_check_at INTEGER,
		last_change_at INTEGER,
		last_error TEXT,
		created_at INTEGER NOT NULL,
		UNIQUE (source_id, dest_id)
	) STRICT;
	CREATE TABLE cal_sync_copy (
		rule_id TEXT NOT NULL,
		occ_key TEXT NOT NULL,
		uid TEXT NOT NULL,
		start_at INTEGER NOT NULL,
		end_at INTEGER NOT NULL,
		state TEXT NOT NULL DEFAULT 'active',
		PRIMARY KEY (rule_id, occ_key)
	) STRICT;
	CREATE INDEX cal_sync_copy_uid ON cal_sync_copy (uid);
	CREATE TABLE cal_sync_log (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		rule_id TEXT NOT NULL,
		at INTEGER NOT NULL,
		text TEXT NOT NULL
	) STRICT;
	CREATE INDEX cal_sync_log_rule ON cal_sync_log (rule_id, id);
	`,
	// 45: agent keys for /mcp (README "MCP"): one Cloudflare Access Service Token per agent, and
	// when each agent (a key, or an Access sign-in identity) last called /mcp (not journaled).
	`
	CREATE TABLE IF NOT EXISTS agent_key (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		token_id TEXT NOT NULL,
		access_client_id TEXT NOT NULL UNIQUE,
		created_at INTEGER NOT NULL,
		revoked_at INTEGER
	) STRICT;
	CREATE TABLE IF NOT EXISTS agent_seen (
		agent TEXT PRIMARY KEY,
		last_used_at INTEGER NOT NULL
	) STRICT;
	`,
	// 46: runtime-configurable contextual splits (ADR-0011 amended 2026-12-11): contextual rollup
	// assignment + classifier metadata on triage, per-split one-vs-rest binary weights so dynamic
	// splits never collide, and an unjournaled daily AI budget counter.
	`
	ALTER TABLE triage ADD COLUMN rollup_id TEXT;
	ALTER TABLE triage ADD COLUMN splits_version TEXT;
	ALTER TABLE triage ADD COLUMN ai_model TEXT;
	ALTER TABLE triage ADD COLUMN ai_confidence REAL;
	CREATE TABLE IF NOT EXISTS triage_split_model (
		version INTEGER NOT NULL,
		split_id TEXT NOT NULL,
		weights BLOB NOT NULL,
		metrics TEXT NOT NULL DEFAULT '{}',
		state TEXT NOT NULL CHECK (state IN ('shadow', 'live', 'retired')),
		created_at INTEGER NOT NULL,
		PRIMARY KEY (version, split_id)
	) STRICT;
	CREATE INDEX IF NOT EXISTS triage_split_model_state ON triage_split_model (state, split_id);
	CREATE TABLE IF NOT EXISTS triage_ai_budget (
		day TEXT PRIMARY KEY,
		used INTEGER NOT NULL DEFAULT 0
	) STRICT;
	`,
	// 47: admin-managed SMTP servers (ADR-0014 amendment 2026-12-11): server metadata is journaled
	// so routes and configuration survive restore; sealed passwords live in unjournaled
	// `smtp_server_secret` (sealed under MAIL_SMTP_KEY, matching `cal_account_token`).
	`
	CREATE TABLE IF NOT EXISTS smtp_server (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		host TEXT NOT NULL,
		port INTEGER NOT NULL CHECK (port IN (465, 587)),
		username TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		last_test_at INTEGER,
		last_test_ok INTEGER,
		last_test_error TEXT
	) STRICT;
	CREATE TABLE IF NOT EXISTS smtp_server_secret (
		server_id TEXT PRIMARY KEY,
		sealed TEXT NOT NULL
	) STRICT;
	`,
	`
	ALTER TABLE google_cal_sync ADD COLUMN binding TEXT NOT NULL DEFAULT '';
	ALTER TABLE google_cal_item ADD COLUMN staged_seq INTEGER;
	ALTER TABLE google_cal_item ADD COLUMN missing INTEGER NOT NULL DEFAULT 0;
	CREATE INDEX google_missing ON google_cal_item(collection_id, missing);
	CREATE TABLE route_delivery (
		email_id TEXT NOT NULL REFERENCES email(id) ON DELETE CASCADE,
		rule_id TEXT NOT NULL, destination TEXT NOT NULL, attempted_at INTEGER NOT NULL,
		status TEXT NOT NULL CHECK(status IN ('unknown','sent')),
		PRIMARY KEY(email_id, rule_id, destination)
	) STRICT;
	`,
	`
	ALTER TABLE route_delivery ADD COLUMN dismissed_at INTEGER;
	CREATE INDEX route_unconfirmed ON route_delivery(attempted_at) WHERE status='unknown' AND dismissed_at IS NULL;
	CREATE TABLE google_cal_conflict (
		id TEXT PRIMARY KEY, collection_id TEXT NOT NULL, uid TEXT NOT NULL,
		at INTEGER NOT NULL, local_ics TEXT
	) STRICT;
	`,
	`ALTER TABLE triage_correction ADD COLUMN train_category INTEGER NOT NULL DEFAULT 0;`,
	// NULL on legacy rows. Default historical imports to local rules, without rewriting the mailbox.
	`ALTER TABLE email ADD COLUMN contextual_import INTEGER;`,
	// First delivery only. No message text. Keep sampled slots stable across destruction.
	`CREATE TABLE triage_review (
		email_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, day INTEGER NOT NULL, ticket INTEGER NOT NULL,
		version TEXT NOT NULL, pending INTEGER NOT NULL, original TEXT NOT NULL, baseline TEXT NOT NULL,
		candidate TEXT NOT NULL, model TEXT NOT NULL, confidence REAL, important INTEGER NOT NULL,
		initial_group TEXT, baseline_group TEXT, proposed_group TEXT, answered_at INTEGER, label TEXT, chosen_group TEXT,
		group_rated INTEGER NOT NULL DEFAULT 0, important_label INTEGER, cohort TEXT, answer_id TEXT, forwarded INTEGER NOT NULL DEFAULT 0, disposed INTEGER NOT NULL DEFAULT 0,
		UNIQUE(day,thread_id)
	) STRICT;
	CREATE INDEX review_day ON triage_review(day,ticket,email_id);
	CREATE INDEX review_thread ON triage_review(thread_id,day);
	CREATE INDEX review_scored ON triage_review(version,cohort,day) WHERE answered_at IS NOT NULL;`,
	// A separate derived index keeps existing text search available during the metadata backfill.
	`
	CREATE VIRTUAL TABLE email_fts_names USING fts5 (
		filename, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
	);
	INSERT OR REPLACE INTO backup_state (key, value)
		SELECT 'filename_index_pending', '1' WHERE EXISTS (SELECT 1 FROM email);
	`,
	`${GOOGLE_MIGRATION}
CREATE TABLE household_activity(seq INTEGER PRIMARY KEY, actor TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL, op TEXT NOT NULL, detail TEXT) STRICT;`,
	`CREATE INDEX household_activity_by_item ON household_activity(kind,item,seq);`,
	`CREATE TABLE shared_email_state (
		email_id TEXT NOT NULL, member TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
		flagged INTEGER NOT NULL DEFAULT 0, dismissed INTEGER NOT NULL DEFAULT 0,
		opened INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (email_id,member)
	) STRICT;
	CREATE INDEX shared_email_by_member ON shared_email_state(member,dismissed,email_id);
	CREATE TABLE shared_note (
		seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, thread_id TEXT NOT NULL, author TEXT NOT NULL,
		client_id TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL,
		at INTEGER NOT NULL, UNIQUE(author,client_id)
	) STRICT;
	CREATE INDEX shared_note_thread ON shared_note(thread_id,seq);
	CREATE INDEX shared_replies ON outbox(thread_id,created_at);
	CREATE TABLE shared_mention (
		thread_id TEXT NOT NULL, member TEXT NOT NULL, note_id TEXT NOT NULL,
		PRIMARY KEY(thread_id,member)
	) STRICT;`,
	// Dedup log for JMAP VacationResponse auto-replies (at most once per sender per 7 days).
	`CREATE TABLE IF NOT EXISTS vacation_sent (
		sender TEXT PRIMARY KEY,
		sent_at INTEGER NOT NULL
	) STRICT;`,
	// Keep presentation, sensitivity and the owner's correction independent of inbox placement.
	`ALTER TABLE triage ADD COLUMN cards TEXT NOT NULL DEFAULT '[]';
	ALTER TABLE triage ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE triage ADD COLUMN auth_dismissed INTEGER NOT NULL DEFAULT 0;
	CREATE INDEX dismissed_template ON triage_signal(value, at) WHERE kind='not_a_code';
	-- Legacy feedback names only the message. Keep the last explicit owner/device
	-- decision without deriving a sender template or treating use as a correction.
	UPDATE triage SET auth_dismissed=1, sensitive=1 WHERE email_id IN (
		SELECT d.email_id FROM triage_signal d
		WHERE d.kind='not_a_code' AND (d.actor='owner' OR d.actor LIKE 'device:%')
		AND NOT EXISTS (
			SELECT 1 FROM triage_signal p WHERE p.email_id=d.email_id AND p.kind='is_a_code'
			AND (p.actor='owner' OR p.actor LIKE 'device:%')
			AND (p.at, p.rowid) > (d.at, d.rowid)
		)
	);`,
	// One observation per email. Only authenticated merchant evidence can own a tracking key.
	`CREATE TABLE IF NOT EXISTS order_evidence (
		email_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, group_id TEXT,
		evidence TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0
	) STRICT;
	CREATE INDEX IF NOT EXISTS order_group ON order_evidence(group_id);
	CREATE TABLE IF NOT EXISTS order_tracking (
		tracking_key TEXT NOT NULL, email_id TEXT NOT NULL,
		PRIMARY KEY(tracking_key, email_id)
	) STRICT, WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS order_tracking_email ON order_tracking(email_id);`,
];

/** Applies pending migrations inside one transaction. Returns the new version. */
export function migrate(storage: DurableObjectStorage): number {
	const sql = storage.sql;
	sql.exec("CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL) STRICT;");
	const row = sql.exec<{ version: number }>("SELECT version FROM _schema").toArray()[0];
	let version = row?.version ?? 0;
	if (!Number.isSafeInteger(version) || version < 0 || version > MIGRATIONS.length)
		throw new Error("Unsupported mailbox schema. Deploy a compatible Worker before resuming.");
	if (!row) sql.exec("INSERT INTO _schema (version) VALUES (0)");

	storage.transactionSync(() => {
		for (; version < MIGRATIONS.length; version++) {
			const statement = MIGRATIONS[version];
			if (statement) sql.exec(statement);
		}
		sql.exec("UPDATE _schema SET version = ?", version);
	});
	return version;
}

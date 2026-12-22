// SPDX-License-Identifier: AGPL-3.0-only
// Thin SQL layer for the AccountDO. Every mutation goes through `change()`, so the change log
// that backs JMAP state strings is written in the same transaction. Every write is
// also appended to the statement journal (src/backup/journal.ts).
import { encodeArg, journaledTable } from "../backup/journal";

export type ChangeOp = "c" | "u" | "d";

/** JMAP data types that have state strings. */
export type DataType =
	| "Mailbox"
	| "Thread"
	| "Email"
	| "Identity"
	| "EmailSubmission"
	| "EmailDelivery"
	| "ThreadNote"
	| "Collaboration"
	| "AuditEntry"
	| "Setting"
	| "Snooze"
	| "PushDevice"
	| "SharedPushDevice"
	| "AddressBook"
	| "ContactCard"
	| "Calendar"
	| "CalendarEvent"
	| "ReplyOwed"
	| "TriageCorrection"
	| "TriageSuggestion"
	| "TriageReport"
	| "MarketingDigest"
	| "TrackingEvent"
	| "SpamRule"
	| "CalendarFeed"
	| "VacationResponse";

type SqlValue = ArrayBuffer | string | number | null;
export type Row = Record<string, string | number | null>;

export class Store {
	readonly sql: SqlStorage;
	/** Changes made through this instance, for the audit log. */
	readonly written: { type: DataType; id: string; op: ChangeOp }[] = [];
	/**
	 * Shared by every `as()` view. `expedite`: a destroy or submission change asks for the journal
	 * to ship soon. `depth` and `journaled` track the open transaction, so its last
	 * journal row can be marked as a transaction boundary.
	 */
	private readonly flags: {
		expedite: boolean;
		depth: number;
		journaled: boolean;
	};

	/**
	 * @param actor Who caused the changes made through this Store: `owner` (a JMAP client with
	 * the account token), `agent:<oauth client id>` (MCP), or null for the server itself.
	 */
	constructor(
		private readonly storage: DurableObjectStorage,
		readonly accountId: string,
		readonly actor: string | null = null,
		private readonly touched = new Set<DataType>(),
		flags?: { expedite: boolean; depth: number; journaled: boolean },
		private readonly guard?: () => void,
		readonly policy: {
			shared: boolean;
			personalOnly?: boolean;
			members?: string[];
			canPost?: boolean;
			agentRole?: "read" | "draft" | "send";
			requireGoogleAccount?: boolean;
			senders: (() => string[]) | null;
		} = {
			shared: false,
			senders: null,
		},
	) {
		this.sql = storage.sql;
		this.flags = flags ?? { expedite: false, depth: 0, journaled: false };
	}

	/**
	 * The same Store, recording `actor` on its changes. Requests can interleave inside the
	 * AccountDO across awaits, so the actor is bound per request, never set on a shared Store.
	 */
	as(
		actor: string,
		access?: Pick<Store["policy"], "personalOnly" | "members" | "canPost" | "agentRole">,
	): Store {
		return new Store(
			this.storage,
			this.accountId,
			actor,
			this.touched,
			this.flags,
			this.guard,
			access ? { ...this.policy, ...access } : this.policy,
		);
	}

	/**
	 * The same Store, calling `check` before every journaled write, inside the write's
	 * transaction. `check` throws to refuse the write (AccountDO.runJmap: the object was fenced
	 * while the request awaited).
	 */
	guarded(check: () => void): Store {
		return new Store(
			this.storage,
			this.accountId,
			this.actor,
			this.touched,
			this.flags,
			check,
			this.policy,
		);
	}

	all<T extends Record<string, SqlValue> = Row>(query: string, ...args: SqlValue[]): T[] {
		return this.exec<T>(query, args);
	}

	one<T extends Record<string, SqlValue> = Row>(query: string, ...args: SqlValue[]): T | undefined {
		return this.exec<T>(query, args)[0];
	}

	run(query: string, ...args: SqlValue[]): void {
		this.exec(query, args);
	}

	/** Runs a statement, journaling it when it writes a checkpointed table. */
	private exec<T extends Record<string, SqlValue>>(query: string, args: SqlValue[]): T[] {
		const journaled = journaledTable(query);
		if (journaled) this.guard?.();
		const rows = this.sql.exec<T>(query, ...args).toArray();
		if (journaled) {
			// Outside a transaction the statement is its own transaction.
			this.sql.exec(
				"INSERT INTO journal (stmt, args, tx_end) VALUES (?, ?, ?)",
				query,
				JSON.stringify(args.map(encodeArg)),
				this.flags.depth ? 0 : 1,
			);
			if (this.flags.depth) this.flags.journaled = true;
		}
		return rows;
	}

	/**
	 * Runs `fn` in one SQLite transaction. The outermost one marks its last journal row as a
	 * transaction boundary, so backups ship and replay whole transactions only.
	 */
	tx<T>(fn: () => T): T {
		return this.storage.transactionSync(() => {
			this.flags.depth++;
			try {
				const out = fn();
				if (this.flags.depth === 1 && this.flags.journaled)
					this.sql.exec("UPDATE journal SET tx_end = 1 WHERE id = (SELECT MAX(id) FROM journal)");
				return out;
			} finally {
				this.flags.depth--;
				if (!this.flags.depth) this.flags.journaled = false;
			}
		});
	}

	/** Records a change in the log. Returns its sequence number. */
	change(type: DataType, id: string, op: ChangeOp): number {
		return this.recordChange(type, id, op, true);
	}

	/** An invalidation for a member projection is not a change to the shared message. */
	personalChange(type: "Email" | "Mailbox", id: string): number {
		return this.recordChange(type, id, "u", false);
	}

	/** One edit in shared activity. Both immutable Email versions still advance JMAP state. */
	draftEdit(id: string, op: "c" | "d", other: string): number {
		return this.recordChange("Email", id, op, op === "c", other);
	}

	private recordChange(
		type: DataType,
		id: string,
		op: ChangeOp,
		publish: boolean,
		draftReplaces?: string,
	): number {
		this.touched.add(type);
		if (op === "d" || type === "EmailSubmission") this.flags.expedite = true;
		if (this.actor) this.written.push({ type, id, op });
		const row = this.one<{ seq: number }>(
			"INSERT INTO changes (type, id, op, actor) VALUES (?, ?, ?, ?) RETURNING seq",
			type,
			id,
			op,
			this.actor,
		);
		if (
			publish &&
			this.policy.shared &&
			row &&
			["Email", "EmailSubmission", "Mailbox"].includes(type)
		) {
			const snapshot =
				type === "Email" && op !== "d"
					? {
							draftReplaces,
							keywords: this.all("SELECT keyword FROM email_keyword WHERE email_id=?", id).map(
								(x) => x.keyword,
							),
							mailboxes: this.all("SELECT mailbox_id FROM email_mailbox WHERE email_id=?", id).map(
								(x) => x.mailbox_id,
							),
						}
					: type === "EmailSubmission"
						? this.one("SELECT state,email_id FROM outbox WHERE id=?", id)
						: null;
			this.run(
				"INSERT INTO household_activity(seq,actor,at,kind,item,op,detail) VALUES(?,?,?,?,?,?,?)",
				row.seq,
				this.actor ?? "server",
				Date.now(),
				type,
				id,
				op,
				JSON.stringify(snapshot ?? null),
			);
		}
		return row?.seq ?? 0;
	}

	canReadUpload(blobId: string) {
		if (!this.policy.shared) return true;
		if (this.actor?.startsWith("agent:")) return false;
		const who = this.actor?.split(":")[1];
		const stamp = who ? this.storage.kv.get<number>("upload:" + who + ":" + blobId) : undefined;
		return !!stamp && stamp > Date.now() - 86400000;
	}

	/** True once after a destroy or submission change since the last call. */
	takeExpedite(): boolean {
		const v = this.flags.expedite;
		this.flags.expedite = false;
		return v;
	}

	/** Whether `type` is in the pending push set. */
	touches(type: DataType): boolean {
		return this.touched.has(type);
	}

	/** Drops `type` from the pending push set, leaving every other type. */
	untouch(type: DataType): void {
		this.touched.delete(type);
	}

	/** Types changed since the last call, for push notifications. */
	takeTouched(): DataType[] {
		const out = [...this.touched];
		this.touched.clear();
		return out;
	}

	meta(key: string): string | undefined {
		return this.one<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value;
	}

	setMeta(key: string, value: string): void {
		this.run(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			key,
			value,
		);
	}

	/** Restore epoch. Changes on every restore so old state strings stop working. */
	epoch(): string {
		let epoch = this.meta("epoch");
		if (!epoch) {
			epoch = Date.now().toString(36);
			this.setMeta("epoch", epoch);
		}
		return epoch;
	}

	/** Highest seq in the log, across all types. */
	lastSeq(): number {
		return this.one<{ s: number | null }>("SELECT MAX(seq) AS s FROM changes")?.s ?? 0;
	}

	/** Highest seq ever written, even when compaction removed it from the log. */
	issuedSeq(): number {
		const s = this.one<{ s: number | null }>(
			"SELECT seq AS s FROM sqlite_sequence WHERE name = 'changes'",
		)?.s;
		return Math.max(s ?? 0, this.lastSeq());
	}

	maxSeq(type: DataType): number {
		return (
			this.one<{ s: number | null }>("SELECT MAX(seq) AS s FROM changes WHERE type = ?", type)?.s ??
			0
		);
	}

	state(type: DataType): string {
		return `${this.epoch()}-${this.maxSeq(type)}`;
	}

	/** Parses a state string. Returns the seq, or null if it is from another epoch or malformed. */
	parseState(state: string): number | null {
		const parts = state.split("-");
		const [epoch, seq] = parts;
		if (parts.length !== 2 || epoch !== this.epoch() || seq === undefined || !/^\d+$/.test(seq))
			return null;
		return Number(seq);
	}

	/** Rows up to this seq were compacted away (src/account/gc.ts compactChanges()). */
	minSeq(): number {
		return Number(this.meta("compacted_seq") ?? 0);
	}

	/**
	 * True when changes of `type` after `since` may have been compacted away. Compaction keeps
	 * each type's newest row, so a state equal to it (nothing changed since) stays valid.
	 */
	changesLost(type: DataType, since: number): boolean {
		return since < this.minSeq() && since < this.maxSeq(type);
	}

	tombstone(type: string, id: string, receiptId: string | null, seq: number): void {
		this.run(
			"INSERT OR REPLACE INTO tombstone (type, id, receipt_id, destroyed_at, seq) VALUES (?, ?, ?, ?, ?)",
			type,
			id,
			receiptId,
			Date.now(),
			seq,
		);
	}

	/**
	 * Schedules a job. Callers re-arm the alarm afterwards (AccountDO.armAlarm). The id is bound
	 * in the statement, not assigned by AUTOINCREMENT, so a replay inserts the same id whatever
	 * the copy's own job sequence says.
	 */
	enqueueJob(kind: string, dueAt: number, payload: unknown = {}): void {
		const id =
			this.one<{ n: number }>(
				`SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'job'), 0),
					COALESCE((SELECT MAX(id) FROM job), 0)) + 1 AS n`,
			)?.n ?? 1;
		this.run(
			"INSERT INTO job (id, kind, due_at, payload) VALUES (?, ?, ?, ?)",
			id,
			kind,
			dueAt,
			JSON.stringify(payload),
		);
	}
}

// Regression tests for the second review of the December 2026 fixes. Each block names the finding.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { loadCheckpoint, type Manifest, wipe } from "../src/backup/checkpoint";
import { applyJournal, journalKey } from "../src/backup/journal";
import { DavHandler } from "../src/dav/handler";
import { icalExpand } from "../src/mailcore";
import { sha256Hex } from "../src/util/ids";

type Args = Record<string, unknown>;
type Responses = [string, Args, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
];
const OUTBOX_COLUMNS = [
	"id",
	"email_id",
	"identity_id",
	"blob_id",
	"envelope",
	"thread_id",
	"send_at",
	"state",
	"created_at",
	"idempotency_key",
];
const ENVELOPE = JSON.stringify({
	mailFrom: { email: "alex@household.test", parameters: null },
	rcptTo: [{ email: "bob@example.com", parameters: null }],
});

async function jmap(object: string, methodCalls: unknown[]): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, { kind: "owner" });
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

/** Retries a send with `key` and returns what the server says it created. */
async function retry(object: string, key: string): Promise<Args | undefined> {
	const ids = await jmap(object, [["Identity/get", { accountId: "alex" }, "i"]]);
	const identityId = ((ids[0]?.[1].list ?? []) as { id: string }[])[0]?.id;
	const r = await jmap(object, [
		[
			"EmailSubmission/set",
			{
				accountId: "alex",
				create: {
					s: {
						identityId,
						emailId: "gone",
						idempotencyKey: key,
						envelope: JSON.parse(ENVELOPE),
					},
				},
			},
			"s",
		],
	]);
	return (r[0]?.[1].created as Record<string, Args> | undefined)?.s;
}

describe("legacy backups keep send deduplication (finding 1)", () => {
	it("records keys from a schema-10 checkpoint before a later destroy", async () => {
		const name = "legacy-checkpoint";
		const row = ["s-old", "e1", "i1", "b1", ENVELOPE, "t1", 1, "accepted", 1, "legacy-key"];
		const bytes = new TextEncoder().encode(
			`${JSON.stringify(OUTBOX_COLUMNS)}\n${JSON.stringify(row)}\n`,
		);
		const key = "ckpt/legacy/000000000000/outbox.00000.jsonl";
		await env.BLOBS.put(key, bytes);
		// A schema-10 checkpoint has no idempotency table.
		const m: Manifest = {
			format: 1,
			accountId: "alex",
			epoch: "legacy",
			schemaVersion: 10,
			journalId: 0,
			createdAt: new Date().toISOString(),
			files: [{ key, table: "outbox", rows: 1, sha256: await sha256Hex(bytes) }],
		};
		await runInDurableObject(namedStub(env, name), async (_i, state) => {
			const version = migrate(state.storage);
			wipe(state.storage);
			await loadCheckpoint(state.storage, env.BLOBS, m, version, "alex");
			// The submission is destroyed after the restore.
			state.storage.sql.exec("DELETE FROM outbox WHERE id = 's-old'");
		});
		const again = await retry(name, "legacy-key");
		expect(again).toMatchObject({ id: "s-old", undoStatus: "final" });
	});

	it("records keys from a replayed legacy journal before a later destroy", async () => {
		const name = "legacy-journal";
		const insert = `INSERT INTO outbox (${OUTBOX_COLUMNS.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
		// Legacy journal lines carry no transaction marker.
		const lines = [
			[1, insert, ["s-j", "e1", "i1", "b1", ENVELOPE, "t1", 1, "accepted", 1, "journal-key"]],
			[2, "DELETE FROM outbox WHERE id = ?", ["s-j"]],
		];
		const bytes = new TextEncoder().encode(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
		await env.BLOBS.put(journalKey("legacy-j", 1, 2), bytes, {
			customMetadata: { sha256: await sha256Hex(bytes) },
		});
		await runInDurableObject(namedStub(env, name), async (_i, state) => {
			migrate(state.storage);
			const r = await applyJournal(state.storage, env.BLOBS, "legacy-j", 0);
			expect(r.applied).toBe(2);
		});
		const again = await retry(name, "journal-key");
		expect(again).toMatchObject({ id: "s-j", undoStatus: "final" });
	});
});

const ORG = "org@example.org";

function itip(method: string, events: string[][]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		`METHOD:${method}`,
		...events.flat(),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function ev(o: {
	seq: number;
	dtstamp: string;
	rid?: string;
	org?: string;
	att?: string;
	partstat?: string;
	rrule?: boolean | string;
	status?: string;
}): string[] {
	const start = o.rid ?? "20261210T170000Z";
	return [
		"BEGIN:VEVENT",
		"UID:delayed-1",
		`DTSTAMP:${o.dtstamp}`,
		...(o.rid ? [`RECURRENCE-ID:${o.rid}`] : []),
		`DTSTART:${start}`,
		"DURATION:PT1H",
		...(o.rrule ? [typeof o.rrule === "string" ? o.rrule : "RRULE:FREQ=WEEKLY;COUNT=4"] : []),
		`SEQUENCE:${o.seq}`,
		...(o.status ? [`STATUS:${o.status}`] : []),
		"SUMMARY:Sync",
		`ORGANIZER:mailto:${o.org ?? ORG}`,
		`ATTENDEE;PARTSTAT=${o.partstat ?? "NEEDS-ACTION"}:mailto:${o.att ?? "alex@household.test"}`,
		"END:VEVENT",
	];
}

async function withDav(name: string, fn: (h: DavHandler, stored: () => string) => void) {
	await runInDurableObject(namedStub(env, name), async (_i, state) => {
		migrate(state.storage);
		const store = new Store(state.storage, "alex");
		const h = new DavHandler(store.as("owner"), "alex", ["alex@household.test"]);
		const stored = () =>
			state.storage.sql
				.exec<{ data: string }>("SELECT data FROM dav_object WHERE uid = 'delayed-1'")
				.toArray()[0]?.data ?? "";
		fn(h, stored);
	});
}

describe("a delayed invitation doesn't revive a canceled meeting (finding 2)", () => {
	it("keeps the whole event canceled", async () => {
		await withDav("cancel-whole", (h, stored) => {
			const req1 = itip("REQUEST", [ev({ seq: 1, dtstamp: "20261201T000000Z" })]);
			expect(h.applyItip(req1, ORG, null).action).toBe("create");
			const cancel = itip("CANCEL", [
				ev({ seq: 2, dtstamp: "20261202T000000Z", status: "CANCELLED" }),
			]);
			expect(h.applyItip(cancel, ORG, null).action).toBe("update");
			expect(stored()).toContain("STATUS:CANCELLED");
			// The delayed sequence-1 request arrives last.
			expect(h.applyItip(req1, ORG, null)).toMatchObject({ action: "ignore" });
			expect(stored()).toContain("STATUS:CANCELLED");
			// A genuinely newer request reinstates it.
			const req3 = itip("REQUEST", [ev({ seq: 3, dtstamp: "20261203T000000Z" })]);
			expect(h.applyItip(req3, ORG, null).action).toBe("update");
			expect(stored()).not.toContain("STATUS:CANCELLED");
		});
	});

	it("keeps a canceled occurrence excluded", async () => {
		await withDav("cancel-occurrence", (h, stored) => {
			const series = itip("REQUEST", [ev({ seq: 1, dtstamp: "20261201T000000Z", rrule: true })]);
			expect(h.applyItip(series, ORG, null).action).toBe("create");
			const rid = "20261217T170000Z";
			const cancel = itip("CANCEL", [
				ev({ seq: 2, dtstamp: "20261202T000000Z", rid, status: "CANCELLED" }),
			]);
			expect(h.applyItip(cancel, ORG, null).action).toBe("update");
			expect(stored()).toContain(`EXDATE:${rid}`);
			// A delayed sequence-1 override for that occurrence.
			const late = itip("REQUEST", [ev({ seq: 1, dtstamp: "20261201T120000Z", rid })]);
			expect(h.applyItip(late, ORG, null)).toMatchObject({ action: "ignore" });
			expect(stored()).not.toContain(`RECURRENCE-ID:${rid}`);
		});
	});
});

describe("each occurrence has its own reply clock (finding 4)", () => {
	it("applies a delayed reply for one occurrence after a newer reply for another", async () => {
		await withDav("reply-per-occurrence", (h, stored) => {
			const a = "20261217T170000Z";
			const b = "20261224T170000Z";
			const mine = { org: "alex@household.test", att: "bo@example.org" };
			const put = h.handle({
				method: "PUT",
				path: "/dav/calendars/alex/default/delayed-1.ics",
				headers: { "content-type": "text/calendar", "schedule-reply": "F" },
				body: itip("", [
					ev({ seq: 0, dtstamp: "20261201T000000Z", rrule: true, ...mine }),
					ev({ seq: 0, dtstamp: "20261201T000000Z", rid: a, ...mine }),
					ev({ seq: 0, dtstamp: "20261201T000000Z", rid: b, ...mine }),
				]).replace("METHOD:\r\n", ""),
			});
			expect(put.status).toBeLessThan(300);
			const reply = (rid: string, dtstamp: string, partstat: string) =>
				itip("REPLY", [ev({ seq: 0, dtstamp, rid, partstat, ...mine })]);
			// B's reply is newer but arrives first; A's older reply must still apply.
			expect(
				h.applyItip(reply(b, "20261203T000000Z", "DECLINED"), "bo@example.org", null).action,
			).toBe("update");
			expect(
				h.applyItip(reply(a, "20261202T000000Z", "ACCEPTED"), "bo@example.org", null).action,
			).toBe("update");
			expect(stored()).toMatch(/PARTSTAT=ACCEPTED[^\r\n]*bo@example.org/);
			// An older reply for A after that is still ignored.
			expect(
				h.applyItip(reply(a, "20261201T120000Z", "TENTATIVE"), "bo@example.org", null),
			).toMatchObject({
				action: "ignore",
				detail: "older than a reply already applied",
			});
		});
	});
});

describe("expansion completeness follows the rule, not the output (finding 3)", () => {
	const minutely = (extra: string[]) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:m",
			"DTSTAMP:20260101T000000Z",
			"DTSTART:20260101T000000Z",
			"DURATION:PT30S",
			"RRULE:FREQ=MINUTELY",
			...extra,
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
	// 2027-01-01, a year past where 20,000 minutely steps end.
	const start = 1798761600_000;

	it("isn't fooled by EXDATEs", () => {
		const ex = Array.from(
			{ length: 10 },
			(_, m) => `EXDATE:20260101T00${String(m).padStart(2, "0")}00Z`,
		);
		expect(icalExpand(minutely(ex), start, start + 600_000, false).complete).toBe(false);
	});

	it("isn't fooled by a distant override", () => {
		const ics = minutely([]).replace(
			"END:VCALENDAR",
			"BEGIN:VEVENT\r\nUID:m\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20260101T000500Z\r\nDTSTART:20280101T000000Z\r\nDURATION:PT30S\r\nEND:VEVENT\r\nEND:VCALENDAR",
		);
		expect(icalExpand(ics, start, start + 600_000, false).complete).toBe(false);
	});
});

describe("round 3: ledger upgrades and replay", () => {
	/** Puts the object back at schema 11: no ledger triggers, no itip_revision. */
	const toSchema11 = (sql: SqlStorage) => {
		sql.exec("DROP TABLE correspondent");
		sql.exec("ALTER TABLE email DROP COLUMN junk_reason");
		sql.exec("DROP TABLE triage_review");
		sql.exec("ALTER TABLE email DROP COLUMN contextual_import");
		sql.exec("ALTER TABLE email DROP COLUMN imported_by");
		sql.exec("DROP TABLE spam_correction");
		sql.exec("DROP INDEX x_object_sender");
		sql.exec("DROP INDEX gc_candidate_since");
		for (const c of ["sweeps", "swept_at", "failed_alerted_at"])
			sql.exec(`ALTER TABLE receipt DROP COLUMN ${c}`);
		for (const i of ["email_received_thread", "email_thread_received", "x_object_updated"])
			sql.exec(`DROP INDEX ${i}`);
		sql.exec("CREATE INDEX email_received ON email (received_at)");
		sql.exec("CREATE INDEX email_received_id ON email (received_at, id)");
		sql.exec("CREATE INDEX email_thread ON email (thread_id, received_at)");
		for (const table of [
			"gmail_label",
			"gmail_secret",
			"gmail_item",
			"gmail_source",
			"household_activity",
			"shared_email_state",
			"shared_note",
			"shared_mention",
		])
			sql.exec(`DROP TABLE ${table}`);
		sql.exec("DROP INDEX gmail_receipt_match");
		sql.exec("DROP INDEX shared_replies");

		sql.exec("DROP TABLE email_fts_names");
		sql.exec("DROP TABLE email_fts");
		sql.exec(
			"CREATE VIRTUAL TABLE email_fts USING fts5 (subject, addrs, body, content = '', contentless_delete = 1)",
		);
		sql.exec("ALTER TABLE outbox DROP COLUMN hidden");
		for (const i of ["thread", "email", "key", "submission", "at", "created"])
			sql.exec(`DROP INDEX x_object_${i}`);
		sql.exec("DROP INDEX triage_correction_at");
		sql.exec("ALTER TABLE triage_correction DROP COLUMN actor");
		for (const c of ["feed_id", "feed_alerts"])
			sql.exec(`ALTER TABLE dav_collection DROP COLUMN ${c}`);
		sql.exec("DROP TABLE triage_signal");
		sql.exec("DROP TABLE triage_sender");
		sql.exec("DROP TABLE triage_model");
		sql.exec("DROP TABLE triage_shadow");
		sql.exec("DROP TABLE triage_train_state");
		sql.exec("DROP TABLE spam_token");
		sql.exec("DROP TABLE contact_email");
		sql.exec("DROP INDEX outbox_tracking_token");
		for (const c of ["track", "tracking_token", "tracking_state", "released_at"])
			sql.exec(`ALTER TABLE outbox DROP COLUMN ${c}`);
		sql.exec("DROP TABLE triage_correction");
		sql.exec("DROP TABLE triage");
		for (const t of ["email", "outbox", "upload"]) sql.exec(`DROP TRIGGER gc_${t}`);
		sql.exec("DROP TABLE gc_candidate");
		sql.exec("DROP INDEX email_blob");
		sql.exec("DROP INDEX outbox_blob");
		sql.exec("DROP INDEX receipt_forward");
		sql.exec("ALTER TABLE receipt DROP COLUMN forward_alerted_at");
		sql.exec("ALTER TABLE receipt DROP COLUMN forward_resolved_at");
		for (const t of ["add", "remove", "seen", "unseen"])
			sql.exec(`DROP TRIGGER mailbox_thread_${t}`);
		sql.exec("DROP TABLE mailbox_thread");
		sql.exec("DROP INDEX thread_key_thread");
		sql.exec("DROP INDEX recipient_status_rcpt");
		sql.exec("ALTER TABLE job DROP COLUMN done_at");
		sql.exec("DROP TRIGGER outbox_idempotency");
		sql.exec("DROP TRIGGER idempotency_replayed");
		sql.exec("DROP TABLE itip_revision");
		sql.exec("DROP TABLE passkey");
		sql.exec("DROP TABLE webauthn_challenge");
		sql.exec("ALTER TABLE dav_object DROP COLUMN bounds_v");
		sql.exec("DROP TABLE google_cal_conflict");
		sql.exec("DROP TABLE route_delivery");
		sql.exec("DROP INDEX google_missing");
		sql.exec("ALTER TABLE google_cal_item DROP COLUMN staged_seq");
		sql.exec("ALTER TABLE google_cal_item DROP COLUMN missing");
		sql.exec("ALTER TABLE google_cal_sync DROP COLUMN binding");
		sql.exec("ALTER TABLE google_cal_sync DROP COLUMN account_id");
		for (const t of [
			"cal_account",
			"cal_account_token",
			"cal_sync_rule",
			"cal_sync_copy",
			"cal_sync_log",
		])
			sql.exec(`DROP TABLE ${t}`);
		sql.exec("UPDATE _schema SET version = 11");
	};
	const insert = `INSERT INTO outbox (${OUTBOX_COLUMNS.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
	const ledger =
		"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES (?, ?, ?, ?, ?)";

	it("replays a schema-11 journal that wrote the ledger row itself", async () => {
		const lines = [
			[1, insert, ["s-11", "e1", "i1", "b1", ENVELOPE, "t1", 5, "queued", 7, "k-11"], 0],
			[2, ledger, ["k-11", "s-11", "t1", 5, 7], 1],
			[3, "DELETE FROM outbox WHERE id = ?", ["s-11"], 1],
		];
		const bytes = new TextEncoder().encode(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
		await env.BLOBS.put(journalKey("schema-11", 1, 3), bytes, {
			customMetadata: { sha256: await sha256Hex(bytes) },
		});
		await runInDurableObject(namedStub(env, "schema-11-replay"), async (_i, state) => {
			migrate(state.storage);
			const r = await applyJournal(state.storage, env.BLOBS, "schema-11", 0);
			expect(r.applied).toBe(3);
		});
		expect(await retry("schema-11-replay", "k-11")).toMatchObject({
			id: "s-11",
			undoStatus: "final",
		});
	});

	it("still rejects a ledger row that conflicts with the outbox", async () => {
		await runInDurableObject(namedStub(env, "schema-11-conflict"), async (_i, state) => {
			migrate(state.storage);
			const sql = state.storage.sql;
			sql.exec(insert, "s-c", "e1", "i1", "b1", ENVELOPE, "t1", 5, "queued", 7, "k-c");
			expect(() => sql.exec(ledger, "k-c", "s-other", "t1", 5, 7)).toThrow(/UNIQUE/);
		});
	});

	it("backfills keys an existing schema-11 object never recorded", async () => {
		await runInDurableObject(namedStub(env, "schema-11-upgrade"), async (_i, state) => {
			const sql = state.storage.sql;
			toSchema11(sql);
			// An iTIP send wrote its outbox row without a ledger row.
			sql.exec(insert, "s-i", "e1", "i1", "b1", ENVELOPE, "t1", 5, "held", 7, "itip:x");
			expect(migrate(state.storage)).toBe(MIGRATIONS.length);
			sql.exec("DELETE FROM outbox WHERE id = 's-i'");
			const row = sql
				.exec("SELECT submission_id FROM idempotency WHERE key = 'itip:x'")
				.toArray()[0];
			expect(row).toEqual({ submission_id: "s-i" });
		});
	});
});

describe("round 3: calendar", () => {
	const daily = "RRULE:FREQ=DAILY;COUNT=3";
	const count = (ics: string) =>
		icalExpand(ics, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)).instances.length;

	it("keeps a canceled occurrence through a delayed series update", async () => {
		await withDav("cancel-then-series", (h, stored) => {
			const series = (seq: number, dtstamp: string) =>
				itip("REQUEST", [ev({ seq, dtstamp, rrule: daily })]);
			expect(h.applyItip(series(0, "20261201T000000Z"), ORG, null).action).toBe("create");
			expect(count(stored())).toBe(3);
			// The organizer updates the series (sequence 1), then cancels day two (sequence 2).
			const update = series(1, "20261202T000000Z");
			const cancel = itip("CANCEL", [
				ev({ seq: 2, dtstamp: "20261203T000000Z", rid: "20261211T170000Z", status: "CANCELLED" }),
			]);
			expect(h.applyItip(cancel, ORG, null).action).toBe("update");
			expect(count(stored())).toBe(2);
			// The update arrives late.
			expect(h.applyItip(update, ORG, null).action).toBe("update");
			expect(count(stored())).toBe(2);
		});
	});

	it("lets an attendee answer one occurrence of a plain series", async () => {
		await withDav("reply-plain-series", (h, stored) => {
			const mine = { org: "alex@household.test", att: "bo@example.org" };
			const put = h.handle({
				method: "PUT",
				path: "/dav/calendars/alex/default/delayed-1.ics",
				headers: { "content-type": "text/calendar" },
				body: itip("", [
					ev({ seq: 0, dtstamp: "20261201T000000Z", rrule: daily, ...mine }),
				]).replace("METHOD:\r\n", ""),
			});
			expect(put.status).toBeLessThan(300);
			const decline = itip("REPLY", [
				ev({
					seq: 0,
					dtstamp: "20261202T000000Z",
					rid: "20261211T170000Z",
					partstat: "DECLINED",
					...mine,
				}),
			]);
			expect(h.applyItip(decline, "bo@example.org", null).action).toBe("update");
			const data = stored();
			expect(data).toContain("RECURRENCE-ID:20261211T170000Z");
			expect(data).toMatch(/PARTSTAT=DECLINED[^\r\n]*bo@example.org/);
			// The master and the other days are untouched, and there are still three occurrences.
			expect(data).toMatch(/PARTSTAT=NEEDS-ACTION[^\r\n]*bo@example.org/);
			expect(count(data)).toBe(3);
			// A day that isn't in the series gets no override.
			const stray = itip("REPLY", [
				ev({
					seq: 0,
					dtstamp: "20261202T000000Z",
					rid: "20261220T170000Z",
					partstat: "DECLINED",
					...mine,
				}),
			]);
			expect(h.applyItip(stray, "bo@example.org", null).action).toBe("ignore");
		});
	});
});

describe("round 4: occurrence overrides keep the occurrence's own length", () => {
	const DENVER = [
		"BEGIN:VTIMEZONE",
		"TZID:America/Denver",
		"BEGIN:STANDARD",
		"DTSTART:19701101T020000",
		"RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
		"TZOFFSETFROM:-0600",
		"TZOFFSETTO:-0700",
		"END:STANDARD",
		"BEGIN:DAYLIGHT",
		"DTSTART:19700308T020000",
		"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
		"TZOFFSETFROM:-0700",
		"TZOFFSETTO:-0600",
		"END:DAYLIGHT",
		"END:VTIMEZONE",
	];
	const series = (timing: string[]) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			...DENVER,
			"BEGIN:VEVENT",
			"UID:delayed-1",
			"DTSTAMP:20261201T000000Z",
			...timing,
			"SEQUENCE:0",
			"SUMMARY:Sync",
			"ORGANIZER:mailto:alex@household.test",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bo@example.org",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
	const reply = (rid: string) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			"METHOD:REPLY",
			...DENVER,
			"BEGIN:VEVENT",
			"UID:delayed-1",
			"DTSTAMP:20261202T000000Z",
			rid,
			"SEQUENCE:0",
			"ORGANIZER:mailto:alex@household.test",
			"ATTENDEE;PARTSTAT=DECLINED:mailto:bo@example.org",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
	/** Stores the series, declines one occurrence, and returns the stored override and data. */
	const decline = (name: string, timing: string[], rid: string) =>
		new Promise<{ override: string; data: string }>((done, fail) => {
			withDav(name, (h, stored) => {
				const put = h.handle({
					method: "PUT",
					path: "/dav/calendars/alex/default/delayed-1.ics",
					headers: { "content-type": "text/calendar" },
					body: series(timing),
				});
				expect(put.status).toBeLessThan(300);
				expect(h.applyItip(reply(rid), "bo@example.org", null).action).toBe("update");
				const data = stored();
				const blocks = data.split("BEGIN:VEVENT").slice(1);
				const override = blocks.find((b) => b.includes("RECURRENCE-ID")) ?? "";
				done({ override, data });
			}).catch(fail);
		});

	it("resolves mixed local and UTC endpoints", async () => {
		// 10:00 MST to 18:00Z is one hour.
		const { override } = await decline(
			"dur-mixed",
			[
				"DTSTART;TZID=America/Denver:20261210T100000",
				"DTEND:20261210T180000Z",
				"RRULE:FREQ=DAILY;COUNT=3",
			],
			"RECURRENCE-ID;TZID=America/Denver:20261211T100000",
		);
		expect(override).toContain("DURATION:PT3600S");
	});

	it("keeps the exact duration across spring DST", async () => {
		// 00:00 MST to 04:00 MDT on 2027-03-14 is three hours.
		const { override } = await decline(
			"dur-dst",
			[
				"DTSTART;TZID=America/Denver:20270314T000000",
				"DTEND;TZID=America/Denver:20270314T040000",
				"RRULE:FREQ=DAILY;COUNT=3",
			],
			"RECURRENCE-ID;TZID=America/Denver:20270315T000000",
		);
		expect(override).toContain("DURATION:PT10800S");
	});

	it("gives an all-day occurrence a day duration", async () => {
		const { override } = await decline(
			"dur-allday",
			["DTSTART;VALUE=DATE:20261210", "DTEND;VALUE=DATE:20261211", "RRULE:FREQ=DAILY;COUNT=3"],
			"RECURRENCE-ID;VALUE=DATE:20261211",
		);
		expect(override).toContain("DTSTART;VALUE=DATE:20261211");
		expect(override).toContain("DURATION:P1D");
		expect(override).not.toMatch(/PT\d+S/);
	});

	it.each(["DURATION:PT1H", "DTEND:20261210T180000Z"])(
		"replaces an RDATE occurrence and keeps its period (master %s)",
		async (length) => {
			const timing = [
				"DTSTART:20261210T170000Z",
				length,
				"RRULE:FREQ=DAILY;COUNT=2",
				"RDATE;VALUE=PERIOD:20261220T170000Z/PT2H",
			];
			const window = (ics: string) =>
				icalExpand(ics, Date.UTC(2026, 11, 20), Date.UTC(2026, 11, 21)).instances;
			expect(window(series(timing))).toHaveLength(1);
			const { override, data } = await decline(
				`dur-rdate-${length.slice(0, 3)}`,
				timing,
				"RECURRENCE-ID:20261220T170000Z",
			);
			expect(override).toContain("DURATION:PT7200S");
			const after = window(data);
			expect(after).toHaveLength(1);
			expect((after[0]?.end ?? 0) - (after[0]?.start ?? 0)).toBe(7_200_000);
		},
	);
});

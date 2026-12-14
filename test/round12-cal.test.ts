// Regression tests for the round 12 review of calendar math, CalDAV queries, scheduling and iMIP.
// Each block names the finding. Calendar cases run against the shipped WASM.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { BOUNDS_VERSION, DavHandler, type DavResponse, rebuildBounds } from "../src/dav/handler";
import { runImipIn } from "../src/dav/imip";
import { applyIncoming, type History, schedulePut } from "../src/dav/scheduling";
import { insertEmail } from "../src/jmap/mail";
import { icalExpand, parseEmail } from "../src/mailcore";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ORG = "org@example.org";
const ANN = "ann@example.org";
const CAL = "/dav/calendars/alex/default/";

function cal(items: string[][], opts: { method?: string; kind?: string } = {}) {
	const kind = opts.kind ?? "VEVENT";
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		...items.flatMap((c) => [`BEGIN:${kind}`, ...c, `END:${kind}`]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const all = (ics: string) => icalExpand(ics, -8.64e15, 8.64e15);
const noHistory = (): History => ({ cancels: new Map(), replies: new Map() });

async function withDav(
	name: string,
	fn: (c: {
		store: Store;
		sql: SqlStorage;
		put(path: string, body: string): DavResponse;
		report(body: string): DavResponse;
	}) => void,
): Promise<void> {
	await runInDurableObject(namedStub(env, name), async (_i, state) => {
		migrate(state.storage);
		const store = new Store(state.storage, "alex");
		const h = new DavHandler(store.as("owner"), "alex", [ME]);
		fn({
			store,
			sql: state.storage.sql,
			put: (path, body) =>
				h.handle({ method: "PUT", path, headers: { "content-type": "text/calendar" }, body }),
			report: (body) => h.handle({ method: "REPORT", path: CAL, headers: { depth: "1" }, body }),
		});
	});
}

const query = (comp: string, start: string, end: string) =>
	`<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${comp}"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

describe("round 12: a reply after a THISANDFUTURE edit (Codex P1-8)", () => {
	it("materializes the moved occurrence, not the original", () => {
		const stored = cal([
			[
				"UID:r",
				"DTSTAMP:20261201T000000Z",
				"DTSTART:20261210T090000Z",
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;COUNT=4",
				"SUMMARY:Old",
				`ORGANIZER:mailto:${ME}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ANN}`,
			],
			[
				"UID:r",
				"DTSTAMP:20261202T000000Z",
				"RECURRENCE-ID;RANGE=THISANDFUTURE:20261211T090000Z",
				"DTSTART:20261211T110000Z",
				"DURATION:PT2H",
				"SEQUENCE:1",
				"SUMMARY:New",
				`ORGANIZER:mailto:${ME}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ANN}`,
			],
		]);
		const reply = cal(
			[
				[
					"UID:r",
					"DTSTAMP:20261203T000000Z",
					"RECURRENCE-ID:20261212T090000Z",
					"SEQUENCE:1",
					`ORGANIZER:mailto:${ME}`,
					`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ANN}`,
				],
			],
			{ method: "REPLY" },
		);
		const r = applyIncoming(reply, ANN, MINE, stored, noHistory());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		const made = data.slice(data.indexOf("RECURRENCE-ID:20261212T090000Z"));
		expect(made).toContain("SUMMARY:New");
		expect(made).toContain("PARTSTAT=ACCEPTED");
		const day12 = all(data).instances.find((i) => i.rid === Date.UTC(2026, 11, 12, 9));
		expect(day12).toMatchObject({
			start: Date.UTC(2026, 11, 12, 11),
			end: Date.UTC(2026, 11, 12, 13),
		});
	});
});

describe("round 12: bounds from older math are rebuilt (Codex P1-9)", () => {
	it("doesn't trust version 1 bounds, and the job recomputes them", async () => {
		expect(BOUNDS_VERSION).toBe(4);
		await withDav("r12-bounds", ({ put, report, sql, store }) => {
			const body = cal([
				["UID:b", "DTSTAMP:20260101T000000Z", "DTSTART:20270301T100000Z", "DURATION:PT1H"],
			]);
			expect(put(`${CAL}b.ics`, body).status).toBe(201);
			sql.exec(
				"UPDATE dav_object SET start_at = ?, end_at = ?, bounds_v = 1",
				Date.UTC(2027, 5, 1),
				Date.UTC(2027, 5, 2),
			);
			expect(report(query("VEVENT", "20270301T000000Z", "20270302T000000Z")).body).toContain(
				"b.ics",
			);
			rebuildBounds(store, "");
			const row = sql
				.exec<{ start_at: number; bounds_v: number }>("SELECT start_at, bounds_v FROM dav_object")
				.toArray()[0];
			expect(row).toEqual({ start_at: Date.UTC(2027, 2, 1, 10), bounds_v: BOUNDS_VERSION });
		});
	});
});

describe("round 12: calendar-query false positives (Codex P2 handler.ts:1653, agy P2-11)", () => {
	it("doesn't match a single event whose EXDATE removes its DTSTART", async () => {
		await withDav("r12-exdate", ({ put, report }) => {
			const body = cal([
				[
					"UID:x",
					"DTSTAMP:20260101T000000Z",
					"DTSTART:20270301T100000Z",
					"DURATION:PT1H",
					"EXDATE:20270301T100000Z",
				],
			]);
			expect(put(`${CAL}x.ics`, body).status).toBe(201);
			expect(report(query("VEVENT", "20270301T000000Z", "20270302T000000Z")).body).not.toContain(
				"x.ics",
			);
		});
	});

	it("doesn't match overrides on either side of the range", async () => {
		await withDav("r12-overrides", ({ put, report }) => {
			const o = (day: string) => [
				"UID:o",
				"DTSTAMP:20260101T000000Z",
				`RECURRENCE-ID:202703${day}T100000Z`,
				`DTSTART:202703${day}T100000Z`,
				"DURATION:PT1H",
			];
			expect(put(`${CAL}o.ics`, cal([o("01"), o("10")])).status).toBe(201);
			expect(report(query("VEVENT", "20270305T000000Z", "20270306T000000Z")).body).not.toContain(
				"o.ics",
			);
			expect(report(query("VEVENT", "20270310T000000Z", "20270311T000000Z")).body).toContain(
				"o.ics",
			);
		});
	});

	it("matches a DUE-only VTODO by (start < DUE) AND (end >= DUE)", async () => {
		await withDav("r12-due", ({ put, report }) => {
			const body = cal([["UID:d", "DTSTAMP:20260101T000000Z", "DUE:20270301T120000Z"]], {
				kind: "VTODO",
			});
			expect(put(`${CAL}d.ics`, body).status).toBe(201);
			expect(report(query("VTODO", "20270301T110000Z", "20270301T120000Z")).body).toContain(
				"d.ics",
			);
			expect(report(query("VTODO", "20270301T120000Z", "20270301T130000Z")).body).not.toContain(
				"d.ics",
			);
		});
	});
});

describe("round 12: canceled occurrences and overrides (agy P2-13, Codex P3 scheduling.ts:933)", () => {
	const master = (seq: number, extra: string[] = []) => [
		"UID:c",
		"DTSTAMP:20261201T000000Z",
		"DTSTART:20270301T100000Z",
		"DURATION:PT1H",
		"RRULE:FREQ=DAILY;COUNT=5",
		`SEQUENCE:${seq}`,
		`ORGANIZER:mailto:${ORG}`,
		`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
		...extra,
	];
	const override = [
		"UID:c",
		"DTSTAMP:20261205T000000Z",
		"RECURRENCE-ID:20270302T100000Z",
		"DTSTART:20270302T140000Z",
		"DURATION:PT1H",
		"SEQUENCE:3",
		`ORGANIZER:mailto:${ORG}`,
		`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
	];
	const history = () => {
		const h = noHistory();
		h.cancels.set("20270302T100000Z", { seq: 2, dtstamp: "20261202T000000Z" });
		return h;
	};

	it("doesn't carry a CANCEL's EXDATE over an override the same REQUEST reinstates", () => {
		const stored = cal([master(2, ["EXDATE:20270302T100000Z"])]);
		const msg = cal([master(2), override], { method: "REQUEST" });
		const r = applyIncoming(msg, ORG, MINE, stored, history());
		expect(r.action).toBe("update");
		expect((r as { data: string }).data).not.toContain("EXDATE");
	});

	it("drops the EXDATE from a stored master when a newer override arrives alone", () => {
		const stored = cal([master(2, ["EXDATE:20270302T100000Z,20270303T100000Z"])]);
		const r = applyIncoming(cal([override], { method: "REQUEST" }), ORG, MINE, stored, history());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		expect(data).toContain("EXDATE:20270303T100000Z\r\n");
		expect(data).not.toContain("20270302T100000Z,");
		expect(all(data).instances.some((i) => i.start === Date.UTC(2027, 2, 2, 14))).toBe(true);
	});
});

describe("round 12: forced REPLY on an override (agy P3-5)", () => {
	it("states our answer from the override we attend", () => {
		const v1 = cal([
			[
				"UID:f",
				"DTSTAMP:20261201T000000Z",
				"DTSTART:20270301T100000Z",
				"RRULE:FREQ=DAILY;COUNT=3",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ANN}`,
			],
			[
				"UID:f",
				"DTSTAMP:20261201T000000Z",
				"RECURRENCE-ID:20270302T100000Z",
				"DTSTART:20270302T100000Z",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE;PARTSTAT=TENTATIVE:mailto:${ME}`,
			],
		]);
		const v2 = v1.replace(
			`RECURRENCE-ID:20270302T100000Z\r\nDTSTART:20270302T100000Z\r\nORGANIZER:`,
			`RECURRENCE-ID:20270302T100000Z\r\nDTSTART:20270302T100000Z\r\nORGANIZER;SCHEDULE-FORCE-SEND=REPLY:`,
		);
		expect(v2).not.toBe(v1);
		const out = schedulePut(v1, v2, MINE, Date.UTC(2026, 11, 5));
		expect(out.messages.map((m) => [m.method, m.partstat])).toEqual([["REPLY", "TENTATIVE"]]);
	});
});

describe("round 12: iMIP legacy reparse (agy P3-7)", () => {
	it("records nothing when the Email is destroyed while a legacy parse is redone", async () => {
		await runInDurableObject(namedStub(env, "r12-imip"), async (_i, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, "alex");
			const raw = new TextEncoder().encode(
				[
					"Authentication-Results: mx.cloudflare.net; spf=fail; dkim=fail; dmarc=fail header.from=example.org",
					`From: <${ORG}>`,
					`To: ${ME}`,
					"Subject: Invite",
					"Content-Type: text/calendar; method=REQUEST; charset=utf-8",
					"",
					cal([["UID:l", "DTSTAMP:20261201T000000Z", "DTSTART:20261210T100000Z"]], {
						method: "REQUEST",
					}),
				].join("\r\n"),
			);
			const blobId = await writeBlob(env.BLOBS, raw);
			// A parse stored before fromCount existed.
			const { fromCount: _f, ...legacy } = parseEmail(raw);
			const emailId = store.tx(() =>
				insertEmail(store, {
					blobId,
					receiptId: null,
					parsed: legacy as ReturnType<typeof parseEmail>,
					receivedAt: Date.now(),
					mailboxIds: [],
					keywords: [],
				}),
			);
			const bucket = {
				get: async (key: string) => {
					state.storage.sql.exec("DELETE FROM email WHERE id = ?", emailId);
					return env.BLOBS.get(key);
				},
			} as unknown as R2Bucket;
			const detail = await runImipIn(
				{ store, bucket, accountId: "alex", addresses: [ME] },
				emailId,
			);
			expect(detail).toBe("gone");
			expect(state.storage.sql.exec("SELECT 1 FROM itip_message").toArray()).toHaveLength(0);
		});
	});
});

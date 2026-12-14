// Regression tests for the round 10 review of mailcore's calendar math and MIME parse, DAV and
// scheduling. Each block names the finding. Calendar cases run against the shipped WASM.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { migrate } from "../src/account/migrations";
import { trustedAuthResults } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	BOUNDS_VERSION,
	DavHandler,
	type DavResponse,
	parseIf,
	rebuildBounds,
} from "../src/dav/handler";
import { applyIncoming, type History, schedulePut } from "../src/dav/scheduling";
import { emailGet, ensureDefaultMailboxes, insertEmail, mailboxByRole } from "../src/jmap/mail";
import type { Args } from "../src/jmap/protocol";
import { icalBounds, icalExpand, parseEmail } from "../src/mailcore";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ORG = "org@example.org";
const CAL = "/dav/calendars/alex/default/";
const H = 3_600_000;

interface Ctx {
	h: DavHandler;
	store: Store;
	sql: SqlStorage;
	put(path: string, body: string): DavResponse;
	req(method: string, path: string, body?: string, headers?: Record<string, string>): DavResponse;
}

async function withDav(name: string, fn: (c: Ctx) => void): Promise<void> {
	await runInDurableObject(namedStub(env, name), async (_i, state) => {
		migrate(state.storage);
		const store = new Store(state.storage, "alex");
		const h = new DavHandler(store.as("owner"), "alex", [ME]);
		const req = (method: string, path: string, body = "", headers: Record<string, string> = {}) =>
			h.handle({ method, path, headers, body });
		fn({
			h,
			store,
			sql: state.storage.sql,
			req,
			put: (path, body) => req("PUT", path, body, { "content-type": "text/calendar" }),
		});
	});
}

function cal(items: string[][], opts: { method?: string; tz?: string[] } = {}): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		...(opts.tz ?? []),
		...items.flatMap((c) => ["BEGIN:VEVENT", ...c, "END:VEVENT"]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const ev = (lines: string[], tz: string[] = []) =>
	cal([["UID:e", "DTSTAMP:20260101T000000Z", ...lines]], { tz });
const all = (ics: string) => icalExpand(ics, -8.64e15, 8.64e15);
const starts = (ics: string) => all(ics).instances.map((i) => i.start);

const PLUS1 = [
	"BEGIN:VTIMEZONE",
	"TZID:Custom Plus One",
	"BEGIN:STANDARD",
	"DTSTART:16010101T000000",
	"TZOFFSETFROM:+0100",
	"TZOFFSETTO:+0100",
	"END:STANDARD",
	"END:VTIMEZONE",
];
const EASTERN = [
	"BEGIN:VTIMEZONE",
	"TZID:Eastern Standard Time",
	"BEGIN:STANDARD",
	"DTSTART:16010101T020000",
	"TZOFFSETFROM:-0400",
	"TZOFFSETTO:-0500",
	"RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11",
	"END:STANDARD",
	"BEGIN:DAYLIGHT",
	"DTSTART:16010101T020000",
	"TZOFFSETFROM:-0500",
	"TZOFFSETTO:-0400",
	"RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3",
	"END:DAYLIGHT",
	"END:VTIMEZONE",
];

describe("round 10: sub-daily RRULE CPU (agy P1-1)", () => {
	const n = (max: number) => Array.from({ length: max }, (_, i) => i).join(",");
	const tenRules = (rule: string) =>
		cal(
			Array.from({ length: 10 }, (_, i) => [
				`UID:u${i}`,
				"DTSTAMP:20260101T000000Z",
				"DTSTART:20261207T000000Z",
				`RRULE:${rule}`,
			]),
		);

	it("refuses BYDAY and BYSETPOS below daily", () => {
		const t = Date.now();
		expect(() =>
			icalBounds(tenRules(`FREQ=HOURLY;INTERVAL=168;BYDAY=TU;BYMINUTE=${n(60)};BYSECOND=${n(60)}`)),
		).toThrow(/BYDAY or BYSETPOS/);
		expect(() => icalBounds(tenRules("FREQ=MINUTELY;BYSETPOS=1"))).toThrow(/BYDAY or BYSETPOS/);
		expect(Date.now() - t).toBeLessThan(1000);
	});

	it("keeps the costliest rules left under a second for a whole object", () => {
		for (const rule of [
			"FREQ=SECONDLY;INTERVAL=86400;BYHOUR=5",
			`FREQ=HOURLY;INTERVAL=24;BYHOUR=5;BYMINUTE=${n(60)};BYSECOND=${n(60)}`,
			`FREQ=MINUTELY;INTERVAL=1440;BYHOUR=5;BYSECOND=${n(60)}`,
			`FREQ=DAILY;INTERVAL=7;BYDAY=TU;BYHOUR=${n(24)};BYMINUTE=${n(30)}`,
			`FREQ=MONTHLY;INTERVAL=12;BYMONTH=6;BYHOUR=${n(24)};BYMINUTE=${n(30)}`,
		]) {
			const t = Date.now();
			try {
				icalExpand(tenRules(rule), 0, 8.64e15);
			} catch {
				// Refused is cheap too.
			}
			expect(Date.now() - t, rule).toBeLessThan(1000);
		}
	});
});

describe("round 10: UNTIL across DST (agy P1-3)", () => {
	const fall = Date.UTC(2026, 9, 31, 5, 30);
	const spring = Date.UTC(2027, 2, 13, 7, 30);

	it("keeps the first 01:30 of the fall-back day before a UTC UNTIL", () => {
		const a = ev([
			"DTSTART;TZID=America/New_York:20261031T013000",
			"DURATION:PT30M",
			"RRULE:FREQ=DAILY;UNTIL=20261101T060000Z",
		]);
		expect(starts(a)).toEqual([fall, Date.UTC(2026, 10, 1, 5, 30)]);
		expect(icalBounds(a)).toEqual({ start: fall, end: Date.UTC(2026, 10, 1, 6) });
		expect(all(a).complete).toBe(true);
	});

	it("keeps a DTSTART that is the only instance before UNTIL", () => {
		const b = ev([
			"DTSTART;TZID=America/New_York:20261101T013000",
			"DURATION:PT30M",
			"RRULE:FREQ=DAILY;UNTIL=20261101T060000Z",
		]);
		expect(starts(b)).toEqual([Date.UTC(2026, 10, 1, 5, 30)]);
	});

	it("drops a skipped step that resolves past UNTIL", () => {
		const c = ev([
			"DTSTART;TZID=America/New_York:20270313T023000",
			"DURATION:PT1H",
			"RRULE:FREQ=DAILY;UNTIL=20270314T070000Z",
		]);
		expect(starts(c)).toEqual([spring]);
		expect(icalBounds(c)).toEqual({ start: spring, end: spring + H });
	});
});

describe("round 10: time zones and the recurrence set (Codex P1-10, agy P2-10, P3-7)", () => {
	it("resolves a custom fixed-offset VTIMEZONE", () => {
		const e = ev(
			[
				"DTSTART;TZID=Custom Plus One:20261210T110000",
				"DTEND;TZID=Custom Plus One:20261210T120000",
			],
			PLUS1,
		);
		expect(all(e).instances).toEqual([
			{ start: Date.UTC(2026, 11, 10, 10), end: Date.UTC(2026, 11, 10, 11), rid: null },
		]);
	});

	it("follows a custom zone's yearly observances like the IANA zone", () => {
		for (const [tz, tzid] of [
			[EASTERN, "Eastern Standard Time"],
			[[], "America/New_York"],
		] as const) {
			const e = ev(
				[`DTSTART;TZID=${tzid}:20261031T013000`, "DURATION:PT30M", "RRULE:FREQ=DAILY;COUNT=3"],
				[...tz],
			);
			expect(starts(e), tzid).toEqual([
				Date.UTC(2026, 9, 31, 5, 30),
				Date.UTC(2026, 10, 1, 5, 30),
				Date.UTC(2026, 10, 2, 6, 30),
			]);
		}
	});

	it("reports a TZID nothing defines as incomplete, with no start", () => {
		const e = ev(["DTSTART;TZID=Nowhere/Special:20261210T110000", "DURATION:PT1H"]);
		expect(all(e).complete).toBe(false);
		expect(icalBounds(e)).toEqual({ start: null, end: null });
	});

	it("resolves explicit RDATEs, DTEND and DUE at repeated or skipped times", () => {
		const rdate = ev([
			"DTSTART;TZID=America/New_York:20261030T013000",
			"DURATION:PT30M",
			"RDATE;TZID=America/New_York:20261101T013000",
		]);
		expect(starts(rdate)).toEqual([Date.UTC(2026, 9, 30, 5, 30), Date.UTC(2026, 10, 1, 5, 30)]);
		const end = ev(["DTSTART:20261101T050000Z", "DTEND;TZID=America/New_York:20261101T013000"]);
		expect(all(end).instances).toEqual([
			{ start: Date.UTC(2026, 10, 1, 5), end: Date.UTC(2026, 10, 1, 5, 30), rid: null },
		]);
		const skipped = ev([
			"DTSTART:20270310T120000Z",
			"DURATION:PT1H",
			"RDATE;TZID=America/New_York:20270314T023000",
		]);
		expect(starts(skipped)).toEqual([Date.UTC(2027, 2, 10, 12), Date.UTC(2027, 2, 14, 7, 30)]);
	});

	it("counts an instant once when the rule and an RDATE both give it", () => {
		const both = ev([
			"DTSTART;TZID=Europe/Berlin:20261210T100000",
			"DURATION:PT1H",
			"RRULE:FREQ=DAILY;COUNT=3",
			"RDATE:20261211T090000Z",
			"EXDATE:20261212T090000Z",
		]);
		expect(starts(both)).toEqual([Date.UTC(2026, 11, 10, 9), Date.UTC(2026, 11, 11, 9)]);
	});

	it("resolves a rule step that equals a UTC RDATE", () => {
		const e = ev([
			"DTSTART;TZID=America/New_York:20270314T023000",
			"DURATION:PT1H",
			"RRULE:FREQ=DAILY;COUNT=2",
			"RDATE:20270315T023000Z",
		]);
		expect(starts(e)).toEqual([
			Date.UTC(2027, 2, 14, 7, 30),
			Date.UTC(2027, 2, 15, 2, 30),
			Date.UTC(2027, 2, 15, 6, 30),
		]);
	});
});

describe("round 10: MIME parse limits (agy P1-2, Codex P1-12)", () => {
	const enc = (s: string) => new TextEncoder().encode(s);

	it("caps header names and Content-Language", () => {
		const langs = Array.from({ length: 100 }, (_, i) => `x-${"l".repeat(500)}${i}`).join(", ");
		const p = parseEmail(
			enc(
				`X-${"a".repeat(200_000)}: 1\r\nFrom: a@example.com\r\nContent-Language: ${langs}\r\n\r\nx\r\n`,
			),
		);
		expect(p.headers[0]?.[0].length).toBeLessThanOrEqual(256);
		expect(p.parts[0]?.language).toHaveLength(16);
	});

	it("keeps the stored parse within 256 KiB and reads cut headers from the message", async () => {
		const lines = ["From: a@example.com", "To: b@example.com", "Subject: big"];
		for (let i = 0; i < 40; i++) lines.push(`X-Big-${i}: ${"v".repeat(16 * 1024)}`);
		lines.push("X-Last: the end", "", "body", "");
		const bytes = enc(lines.join("\r\n"));
		const parsed = parseEmail(bytes);
		const { searchText: _s, ...stored } = parsed;
		expect(enc(JSON.stringify(stored)).length).toBeLessThanOrEqual(256 * 1024);
		expect(parsed.truncated).toBe(true);
		expect(parsed.headersTruncated).toBe(true);
		expect(parsed.headers.some(([n]) => n === "X-Last")).toBe(false);
		await runInDurableObject(namedStub(env, "r10-parse"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => ensureDefaultMailboxes(store));
			const blobId = await writeBlob(env.BLOBS, bytes);
			const id = store.tx(() =>
				insertEmail(store, {
					blobId,
					receiptId: null,
					parsed,
					receivedAt: 1,
					mailboxIds: [mailboxByRole(store, "inbox") as string],
					keywords: [],
				}),
			);
			const r = await emailGet(
				{ store, bucket: env.BLOBS, domain: "household.test" },
				{
					accountId: "alex",
					ids: [id],
					properties: ["subject", "headers", "header:X-Last:asText"],
				},
			);
			const got = (r.list as Args[])[0] as Args;
			expect(got.subject).toBe("big");
			expect(got["header:X-Last:asText"]).toBe("the end");
			expect((got.headers as unknown[]).length).toBe(lines.length - 3);
		});
	});
});

describe("round 10: zero-length final occurrence and stored bounds (Codex P1-11)", () => {
	const query = (start: string, end: string) =>
		`<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

	it("matches a series whose last instance is zero-length at the range start", async () => {
		await withDav("r10-zero", ({ put, req }) => {
			const body = cal([
				[
					"UID:z",
					"DTSTAMP:20260101T000000Z",
					"DTSTART:20270301T100000Z",
					"RRULE:FREQ=DAILY;COUNT=3",
				],
			]);
			expect(put(`${CAL}z.ics`, body).status).toBe(201);
			const r = req("REPORT", CAL, query("20270303T100000Z", "20270304T000000Z"), { depth: "1" });
			expect(r.body).toContain("z.ics");
			const after = req("REPORT", CAL, query("20270303T100001Z", "20270304T000000Z"), {
				depth: "1",
			});
			expect(after.body).not.toContain("z.ics");
		});
	});

	it("doesn't trust bounds from older time math, and the job recomputes them", async () => {
		await withDav("r10-stale", ({ put, req, sql, store }) => {
			const body = cal([
				[
					"UID:s",
					"DTSTAMP:20260101T000000Z",
					"DTSTART;TZID=Custom Plus One:20270301T110000",
					"DURATION:PT1H",
				],
			]).replace("PRODID:-//t//EN\r\n", `PRODID:-//t//EN\r\n${PLUS1.join("\r\n")}\r\n`);
			expect(put(`${CAL}s.ics`, body).status).toBe(201);
			const row = () =>
				sql
					.exec<{ start_at: number; end_at: number; bounds_v: number }>(
						"SELECT start_at, end_at, bounds_v FROM dav_object WHERE name = 's.ics'",
					)
					.toArray()[0];
			expect(row()).toEqual({
				start_at: Date.UTC(2027, 2, 1, 10),
				end_at: Date.UTC(2027, 2, 1, 11),
				bounds_v: BOUNDS_VERSION,
			});
			// What an older release stored: 11:00 read as UTC.
			sql.exec(
				"UPDATE dav_object SET start_at = ?, end_at = ?, bounds_v = 0 WHERE name = 's.ics'",
				Date.UTC(2027, 2, 1, 11),
				Date.UTC(2027, 2, 1, 12),
			);
			const window = query("20270301T100000Z", "20270301T103000Z");
			expect(req("REPORT", CAL, window, { depth: "1" }).body).toContain("s.ics");
			rebuildBounds(store, "");
			expect(row()).toMatchObject({ start_at: Date.UTC(2027, 2, 1, 10), bounds_v: BOUNDS_VERSION });
			expect(req("REPORT", CAL, window, { depth: "1" }).body).toContain("s.ics");
			const jobs = sql
				.exec<{ payload: string }>("SELECT payload FROM job WHERE kind = 'davbounds'")
				.toArray();
			expect(jobs).toHaveLength(1);
			// The continuation finds nothing left and stops.
			rebuildBounds(store, JSON.parse(jobs[0]?.payload as string).after);
			expect(sql.exec("SELECT 1 FROM job WHERE kind = 'davbounds'").toArray()).toHaveLength(1);
		});
	});
});

describe("round 10: scheduling (Codex P2 scheduling.ts, agy P2-11, P2-12, P3-7)", () => {
	const master = (extra: string[] = []) => [
		"UID:s-1",
		"DTSTAMP:20261201T000000Z",
		"DTSTART;TZID=Custom Plus One:20270301T110000",
		"DURATION:PT1H",
		"RRULE:FREQ=DAILY;COUNT=5",
		"SEQUENCE:0",
		`ORGANIZER:mailto:${ORG}`,
		`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
		...extra,
	];
	const noHistory = (): History => ({ cancels: new Map(), replies: new Map() });

	it("keeps a delayed occurrence canceled when only the stored event defines its zone", () => {
		const stored = cal([master()], { tz: PLUS1 });
		const history = noHistory();
		history.cancels.set("20270302T100000Z", { seq: 1, dtstamp: "20261202T000000Z" });
		const delayed = cal(
			[
				[
					"UID:s-1",
					"DTSTAMP:20261201T000000Z",
					"RECURRENCE-ID;TZID=Custom Plus One:20270302T110000",
					"DTSTART;TZID=Custom Plus One:20270302T120000",
					"DURATION:PT1H",
					"SEQUENCE:0",
					`ORGANIZER:mailto:${ORG}`,
					`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
				],
			],
			{ method: "REQUEST" },
		);
		expect(applyIncoming(delayed, ORG, MINE, stored, history)).toMatchObject({
			action: "ignore",
			detail: "older than a CANCEL",
		});
	});

	it("doesn't turn a stored override into an EXDATE when the master arrives", () => {
		const override = [
			"UID:s-1",
			"DTSTAMP:20261201T000000Z",
			"RECURRENCE-ID:20270302T100000Z",
			"DTSTART:20270302T120000Z",
			"DURATION:PT1H",
			"SEQUENCE:0",
			`ORGANIZER:mailto:${ORG}`,
			`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
		];
		const history = noHistory();
		history.cancels.set("20270302T100000Z", { seq: 0, dtstamp: "20261202T000000Z" });
		const r = applyIncoming(
			cal([master()], { method: "REQUEST", tz: PLUS1 }),
			ORG,
			MINE,
			cal([override]),
			history,
		);
		expect(r.action).toBe("update");
		expect((r as { data: string }).data).not.toContain("EXDATE");
	});

	it("sends a REPLY that SCHEDULE-FORCE-SEND=REPLY asks for", () => {
		const v1 = cal([master()], { tz: PLUS1 });
		const v2 = v1.replace(
			`ORGANIZER:mailto:${ORG}`,
			`ORGANIZER;SCHEDULE-FORCE-SEND=REPLY:mailto:${ORG}`,
		);
		const out = schedulePut(v1, v2, MINE, Date.UTC(2026, 11, 5));
		expect(out.messages.map((m) => m.method)).toEqual(["REPLY"]);
		expect(out.data).not.toContain("SCHEDULE-FORCE-SEND");
		expect(schedulePut(v1, v1, MINE, Date.UTC(2026, 11, 5)).messages).toEqual([]);
	});

	it("ignores a message that would grow the event past the size limit", () => {
		const big = "x".repeat(600_000);
		const stored = cal([master([`DESCRIPTION:${big}`])], { tz: PLUS1 });
		const override = cal(
			[
				[
					"UID:s-1",
					"DTSTAMP:20261202T000000Z",
					"RECURRENCE-ID;TZID=Custom Plus One:20270303T110000",
					"DTSTART;TZID=Custom Plus One:20270303T120000",
					"DURATION:PT1H",
					"SEQUENCE:1",
					`DESCRIPTION:${big}`,
					`ORGANIZER:mailto:${ORG}`,
					`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
				],
			],
			{ method: "REQUEST" },
		);
		expect(applyIncoming(override, ORG, MINE, stored).detail).toMatch(/exceed 1000000 bytes/);
	});

	it("imports only the VTIMEZONEs the event names", () => {
		const r = applyIncoming(
			cal([master()], { method: "REQUEST", tz: [...PLUS1, ...EASTERN] }),
			ORG,
			MINE,
			null,
		);
		expect(r.action).toBe("create");
		const data = (r as { data: string }).data;
		expect(data).toContain("TZID:Custom Plus One");
		expect(data).not.toContain("Eastern Standard Time");
	});

	it("refuses an empty UID, and an older whole-event CANCEL that changes nothing", () => {
		const cancel = (uid: string, seq: number) =>
			cal(
				[
					[
						`UID:${uid}`,
						"DTSTAMP:20261203T000000Z",
						`SEQUENCE:${seq}`,
						`ORGANIZER:mailto:${ORG}`,
						`ATTENDEE:mailto:${ME}`,
					],
				],
				{ method: "CANCEL" },
			);
		expect(applyIncoming(cancel("", 0), ORG, MINE, null)).toEqual({
			action: "ignore",
			detail: "no UID",
		});
		const overrideOnly = cal([
			[
				"UID:s-1",
				"DTSTAMP:20261201T000000Z",
				"RECURRENCE-ID:20270302T100000Z",
				"DTSTART:20270302T120000Z",
				"SEQUENCE:2",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
			],
		]);
		expect(applyIncoming(cancel("s-1", 1), ORG, MINE, overrideOnly)).toMatchObject({
			action: "ignore",
		});
	});
});

describe("round 10: applying iMIP (Codex P2 handler.ts:1107, imip.ts:215)", () => {
	const invite = (uid: string, method = "REQUEST") =>
		cal(
			[
				[
					`UID:${uid}`,
					"DTSTAMP:20261201T000000Z",
					"DTSTART:20270301T100000Z",
					"DURATION:PT1H",
					"SEQUENCE:0",
					`ORGANIZER:mailto:${ORG}`,
					`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
				],
			],
			{ method },
		);

	it("applies a retried message once", async () => {
		await withDav("r10-idem", ({ h, sql }) => {
			const first = h.applyItip(invite("i-1"), ORG, "M1");
			expect(first.action).toBe("create");
			expect(h.applyItip(invite("i-1"), ORG, "M1")).toEqual({
				action: "applied",
				detail: first.detail,
			});
			expect(sql.exec("SELECT 1 FROM itip_message WHERE email_id = 'M1'").toArray()).toHaveLength(
				1,
			);
			expect(sql.exec("SELECT 1 FROM dav_object WHERE uid = 'i-1'").toArray()).toHaveLength(1);
		});
	});

	it("ignores bad calendar data, and lets a storage error through to retry", async () => {
		await withDav("r10-narrow", ({ h, sql }) => {
			expect(h.applyItip("BEGIN:VCALENDAR\r\nEND:VEVENT\r\n", ORG, "M2")).toMatchObject({
				action: "ignore",
				detail: expect.stringMatching(/^unreadable/),
			});
			h.applyItip(invite("i-2"), ORG, "M3");
			sql.exec("DROP TABLE itip_revision");
			expect(() => h.applyItip(invite("i-2", "CANCEL"), ORG, "M4")).toThrow(/itip_revision/);
			// Nothing of it was kept: the retry applies it whole.
			expect(sql.exec("SELECT 1 FROM itip_message WHERE email_id = 'M4'").toArray()).toHaveLength(
				0,
			);
			expect(
				sql.exec("SELECT data FROM dav_object WHERE uid = 'i-2'").toArray()[0]?.data,
			).not.toContain("CANCELLED");
		});
	});
});

describe("round 10: If header and Authentication-Results (Codex P3, agy P3-7)", () => {
	it("refuses coded URLs with whitespace or without a scheme", async () => {
		expect(parseIf("(<urn:uuid:a b>)")).toBeNull();
		expect(parseIf("(< urn:uuid:ab>)")).toBeNull();
		expect(parseIf("(<not a uri>)")).toBeNull();
		expect(parseIf('<http://x/a b> (["e"])')).toBeNull();
		expect(parseIf("(<urn:uuid:ab>)")).not.toBeNull();
		expect(parseIf('</dav/calendars/alex/default/> (["e"])')).not.toBeNull();
		await withDav("r10-if", ({ req }) => {
			expect(req("GET", `${CAL}x.ics`, "", { if: "(<urn:uuid:a b>)" }).status).toBe(400);
		});
	});

	it("requires comments and quoted strings to be closed", () => {
		const head = (v: string) => ({
			headers: [["Authentication-Results", v]] as [string, string][],
		});
		expect(trustedAuthResults(head("mx.cloudflare.net; dmarc=pass (cut short"))).toBeNull();
		expect(trustedAuthResults(head('mx.cloudflare.net; dmarc=pass reason="cut short'))).toBeNull();
		expect(trustedAuthResults(head("mx.cloudflare.net; dmarc=pass (ends in \\"))).toBeNull();
		expect(
			trustedAuthResults(head('mx.cloudflare.net; dmarc=pass (ok) reason="fine"'))?.dmarc,
		).toBe("pass");
	});
});

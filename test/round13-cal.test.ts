// Regression tests for the round 13 review of calendar bounds and scheduling. Each block names
// the finding. Calendar cases run against the shipped WASM.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { DavHandler } from "../src/dav/handler";
import { applyIncoming, type History } from "../src/dav/scheduling";
import { icalExpand } from "../src/mailcore";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ANN = "ann@example.org";
const CAL = "/dav/calendars/alex/default/";

const NY = [
	"BEGIN:VTIMEZONE",
	"TZID:America/New_York",
	"BEGIN:STANDARD",
	"DTSTART:19701101T020000",
	"RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
	"TZOFFSETFROM:-0400",
	"TZOFFSETTO:-0500",
	"END:STANDARD",
	"BEGIN:DAYLIGHT",
	"DTSTART:19700308T020000",
	"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
	"TZOFFSETFROM:-0500",
	"TZOFFSETTO:-0400",
	"END:DAYLIGHT",
	"END:VTIMEZONE",
];

function cal(items: string[][], opts: { method?: string; zones?: string[] } = {}) {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		...(opts.zones ?? []),
		...items.flatMap((c) => ["BEGIN:VEVENT", ...c, "END:VEVENT"]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const all = (ics: string) => icalExpand(ics, -8.64e15, 8.64e15);
const noHistory = (): History => ({ cancels: new Map(), replies: new Map() });

/** The component of `data` whose RECURRENCE-ID line is exactly `line`. */
function component(data: string, line: string): string {
	const at = data.indexOf(`\r\n${line}\r\n`);
	expect(at, line).toBeGreaterThan(0);
	const begin = data.lastIndexOf("BEGIN:VEVENT", at);
	return data.slice(begin, data.indexOf("END:VEVENT", at));
}

function reply(rid: string, partstat = "ACCEPTED", seq = 1) {
	return cal(
		[
			[
				"UID:r",
				"DTSTAMP:20261203T000000Z",
				`RECURRENCE-ID${rid}`,
				`SEQUENCE:${seq}`,
				`ORGANIZER:mailto:${ME}`,
				`ATTENDEE;PARTSTAT=${partstat}:mailto:${ANN}`,
			],
		],
		{ method: "REPLY" },
	);
}

function series(start: string, range: { rid: string; start: string }, zones: string[] = []) {
	return cal(
		[
			[
				"UID:r",
				"DTSTAMP:20261201T000000Z",
				`DTSTART${start}`,
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;COUNT=4",
				`ORGANIZER:mailto:${ME}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ANN}`,
			],
			[
				"UID:r",
				"DTSTAMP:20261202T000000Z",
				`RECURRENCE-ID;RANGE=THISANDFUTURE${range.rid}`,
				`DTSTART${range.start}`,
				"DURATION:PT2H",
				"SEQUENCE:1",
				"SUMMARY:New",
				`ORGANIZER:mailto:${ME}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ANN}`,
			],
		],
		{ zones },
	);
}

describe("round 13: a reply to a THISANDFUTURE anchor (Codex P2 scheduling.ts:1133)", () => {
	it("answers the anchor alone and keeps the range's participation for later days", () => {
		const stored = series(":20261210T090000Z", {
			rid: ":20261211T090000Z",
			start: ":20261211T110000Z",
		});
		const r = applyIncoming(reply(":20261211T090000Z"), ANN, MINE, stored, noHistory());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		expect(component(data, "RECURRENCE-ID:20261211T090000Z")).toContain("PARTSTAT=ACCEPTED");
		const range = component(data, "RECURRENCE-ID;RANGE=THISANDFUTURE:20261212T090000Z");
		expect(range).toContain("PARTSTAT=NEEDS-ACTION");
		expect(range).toContain("DTSTART:20261212T110000Z");
		// The occurrences are unchanged.
		expect(all(data).instances.map((i) => [i.start, i.end - i.start])).toEqual([
			[Date.UTC(2026, 11, 10, 9), 3_600_000],
			[Date.UTC(2026, 11, 11, 11), 7_200_000],
			[Date.UTC(2026, 11, 12, 11), 7_200_000],
			[Date.UTC(2026, 11, 13, 11), 7_200_000],
		]);
		// A later answer for the next day splits the range again.
		const again = applyIncoming(
			reply(":20261212T090000Z", "DECLINED"),
			ANN,
			MINE,
			data,
			noHistory(),
		);
		const twice = (again as { data: string }).data;
		expect(component(twice, "RECURRENCE-ID:20261212T090000Z")).toContain("PARTSTAT=DECLINED");
		expect(component(twice, "RECURRENCE-ID;RANGE=THISANDFUTURE:20261213T090000Z")).toContain(
			"PARTSTAT=NEEDS-ACTION",
		);
	});

	it("turns a range with no later occurrence into a single override", () => {
		const stored = series(":20261210T090000Z", {
			rid: ":20261213T090000Z",
			start: ":20261213T110000Z",
		});
		const r = applyIncoming(reply(":20261213T090000Z"), ANN, MINE, stored, noHistory());
		const data = (r as { data: string }).data;
		expect(data).not.toContain("THISANDFUTURE");
		expect(component(data, "RECURRENCE-ID:20261213T090000Z")).toContain("PARTSTAT=ACCEPTED");
		expect(all(data).instances).toHaveLength(4);
	});
});

describe("round 13: materialized occurrences keep the DTSTART form (Codex P2 scheduling.ts:779)", () => {
	it("keeps a floating start floating", () => {
		const stored = series(":20261210T110000", {
			rid: ":20261211T110000",
			start: ":20261211T130000",
		});
		const r = applyIncoming(reply(":20261212T110000"), ANN, MINE, stored, noHistory());
		const made = component((r as { data: string }).data, "RECURRENCE-ID:20261212T110000");
		expect(made).toContain("DTSTART:20261212T130000\r\n");
		expect(made).toContain("PARTSTAT=ACCEPTED");
	});

	it("keeps a local start in its TZID", () => {
		const tz = ";TZID=America/New_York";
		const stored = series(
			`${tz}:20261210T090000`,
			{ rid: `${tz}:20261211T090000`, start: `${tz}:20261211T100000` },
			NY,
		);
		const r = applyIncoming(reply(`${tz}:20261212T090000`), ANN, MINE, stored, noHistory());
		const made = component((r as { data: string }).data, `RECURRENCE-ID${tz}:20261212T090000`);
		expect(made).toContain(`DTSTART${tz}:20261212T100000\r\n`);
	});
});

describe("round 13: unknown bounds stay open (Codex P2 handler.ts:1525)", () => {
	it("matches an event ending in a zone mailcore can't follow", async () => {
		// The STANDARD rule uses BYSETPOS, which this server doesn't follow: mailcore reads the
		// zone by its name and reports the bounds unknown.
		const zone = NY.map((l) =>
			l === "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU"
				? "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=SU;BYSETPOS=1"
				: l,
		);
		const body = cal(
			[
				[
					"UID:u",
					"DTSTAMP:20260101T000000Z",
					"DTSTART:20260701T120000Z",
					"DTEND;TZID=America/New_York:20260701T130000",
				],
			],
			{ zones: zone },
		);
		await runInDurableObject(namedStub(env, "r13-open-bounds"), async (_i, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store.as("owner"), "alex", [ME]);
			const put = h.handle({
				method: "PUT",
				path: `${CAL}u.ics`,
				headers: { "content-type": "text/calendar" },
				body,
			});
			expect(put.status).toBe(201);
			const row = state.storage.sql
				.exec<{ start_at: number | null; end_at: number | null }>(
					"SELECT start_at, end_at FROM dav_object",
				)
				.toArray()[0];
			expect(row).toEqual({ start_at: null, end_at: null });
			const report = h.handle({
				method: "REPORT",
				path: CAL,
				headers: { depth: "1" },
				body: `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20260701T150000Z" end="20260701T160000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
			});
			expect(report.body).toContain("u.ics");
		});
	});
});

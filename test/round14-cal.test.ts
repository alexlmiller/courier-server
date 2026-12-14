// Regression tests for the round 14 review of scheduling. Each block names the finding. Calendar
// cases run against the shipped WASM.
import { describe, expect, it } from "vitest";
import { applyIncoming, type History } from "../src/dav/scheduling";
import { icalExpand } from "../src/mailcore";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ANN = "ann@example.org";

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

function cal(items: string[][], opts: { method?: string; zones?: string[]; kind?: string } = {}) {
	const kind = opts.kind ?? "VEVENT";
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		...(opts.zones ?? []),
		...items.flatMap((c) => [`BEGIN:${kind}`, ...c, `END:${kind}`]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const noHistory = (): History => ({ cancels: new Map(), replies: new Map() });
const starts = (ics: string) =>
	icalExpand(ics, -8.64e15, 8.64e15).instances.map((i) => [i.start, i.end - i.start, i.rid]);

/** The component of `data` whose RECURRENCE-ID line is exactly `line`. */
function component(data: string, line: string, kind = "VEVENT"): string {
	const at = data.indexOf(`\r\n${line}\r\n`);
	expect(at, line).toBeGreaterThan(0);
	const begin = data.lastIndexOf(`BEGIN:${kind}`, at);
	return data.slice(begin, data.indexOf(`END:${kind}`, at));
}

function reply(rid: string, kind = "VEVENT") {
	return cal(
		[
			[
				"UID:r",
				"DTSTAMP:20261203T000000Z",
				`RECURRENCE-ID${rid}`,
				"SEQUENCE:1",
				`ORGANIZER:mailto:${ME}`,
				`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ANN}`,
			],
		],
		{ method: "REPLY", kind },
	);
}

const who = [`ORGANIZER:mailto:${ME}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ANN}`];

function series(
	master: string[],
	range: string[],
	opts: { zones?: string[]; kind?: string; more?: string[][] } = {},
) {
	return cal(
		[
			["UID:r", "DTSTAMP:20261201T000000Z", ...master, ...who],
			["UID:r", "DTSTAMP:20261202T000000Z", ...range, "SEQUENCE:1", ...who],
			...(opts.more ?? []),
		],
		opts,
	);
}

describe("round 14: a range is reanchored in its own zone (Codex P2 scheduling.ts:892)", () => {
	for (const [form, zones] of [
		["embedded VTIMEZONE", NY],
		["IANA TZID without VTIMEZONE", []],
	] as const) {
		const tz = ";TZID=America/New_York";
		it(`keeps the written move across the spring-forward gap (${form})`, () => {
			// 01:30 daily; from Mar 13 moved to 02:30, which Mar 14 skips (03:30 EDT).
			const stored = series(
				[`DTSTART${tz}:20270312T013000`, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=5"],
				[
					`RECURRENCE-ID;RANGE=THISANDFUTURE${tz}:20270313T013000`,
					`DTSTART${tz}:20270313T023000`,
					"DURATION:PT1H",
				],
				{ zones: [...zones] },
			);
			const before = starts(stored);
			const r = applyIncoming(reply(`${tz}:20270313T013000`), ANN, MINE, stored, noHistory());
			expect(r.action).toBe("update");
			const data = (r as { data: string }).data;
			expect(component(data, `RECURRENCE-ID${tz}:20270313T013000`)).toContain("PARTSTAT=ACCEPTED");
			const range = component(data, `RECURRENCE-ID${tz};RANGE=THISANDFUTURE:20270314T013000`);
			expect(range).toContain(`DTSTART${tz}:20270314T023000\r\n`);
			expect(data).not.toMatch(/DTSTART:\d{8}T\d{6}Z/);
			expect(starts(data)).toEqual(before);
			// Mar 15 is still 02:30 EDT.
			expect(before[3]?.[0]).toBe(Date.UTC(2027, 2, 15, 6, 30));
		});

		it(`keeps local times across a DST change (${form})`, () => {
			const stored = series(
				[`DTSTART${tz}:20270312T090000`, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=4"],
				[
					`RECURRENCE-ID;RANGE=THISANDFUTURE${tz}:20270313T090000`,
					`DTSTART${tz}:20270313T100000`,
					`DTEND${tz}:20270313T110000`,
				],
				{ zones: [...zones] },
			);
			const before = starts(stored);
			const r = applyIncoming(reply(`${tz}:20270313T090000`), ANN, MINE, stored, noHistory());
			const data = (r as { data: string }).data;
			const range = component(data, `RECURRENCE-ID${tz};RANGE=THISANDFUTURE:20270314T090000`);
			expect(range).toContain(`DTSTART${tz}:20270314T100000\r\n`);
			expect(range).toContain(`DTEND${tz}:20270314T110000\r\n`);
			expect(starts(data)).toEqual(before);
			// Mar 15 is 10:00 EDT.
			expect(before[3]?.[0]).toBe(Date.UTC(2027, 2, 15, 14));
		});
	}
});

describe("round 14: a DUE-only range moved earlier (Codex P2 scheduling.ts:866)", () => {
	it("finds the next occurrence by RECURRENCE-ID and keeps the later override", () => {
		const stored = series(
			["DUE:20261210T090000Z", "RRULE:FREQ=DAILY;COUNT=4"],
			["RECURRENCE-ID;RANGE=THISANDFUTURE:20261211T090000Z", "DUE:20261201T090000Z"],
			{
				kind: "VTODO",
				more: [
					[
						"UID:r",
						"DTSTAMP:20261202T000000Z",
						"RECURRENCE-ID:20261213T090000Z",
						"DUE:20261220T090000Z",
						"SEQUENCE:1",
						...who,
					],
				],
			},
		);
		const before = starts(stored);
		const r = applyIncoming(reply(":20261211T090000Z", "VTODO"), ANN, MINE, stored, noHistory());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		const range = component(data, "RECURRENCE-ID;RANGE=THISANDFUTURE:20261212T090000Z", "VTODO");
		expect(range).toContain("DUE:20261202T090000Z");
		expect(component(data, "RECURRENCE-ID:20261213T090000Z", "VTODO")).toContain(
			"DUE:20261220T090000Z",
		);
		expect(starts(data)).toEqual(before);
	});
});

describe("round 14: an all-day series turned timed (Codex P2 scheduling.ts:833)", () => {
	it("gives a materialized timed occurrence a timed DURATION", () => {
		const stored = series(
			["DTSTART;VALUE=DATE:20261210", "RRULE:FREQ=DAILY;COUNT=4"],
			[
				"RECURRENCE-ID;RANGE=THISANDFUTURE;VALUE=DATE:20261211",
				"DTSTART:20261211T090000Z",
				"DURATION:PT2H",
			],
		);
		const before = starts(stored);
		const r = applyIncoming(reply(";VALUE=DATE:20261212"), ANN, MINE, stored, noHistory());
		const data = (r as { data: string }).data;
		const made = component(data, "RECURRENCE-ID;VALUE=DATE:20261212");
		expect(made).toContain("DTSTART:20261212T090000Z\r\n");
		expect(made).toContain("DURATION:PT7200S\r\n");
		expect(made).toContain("PARTSTAT=ACCEPTED");
		expect(starts(data)).toEqual(before);
	});
});

describe("round 14: an unresolved range anchor (Codex P2 scheduling.ts:1244)", () => {
	it("leaves the object untouched", () => {
		// A STANDARD rule with BYSETPOS, which this server doesn't follow, under a name mailcore
		// doesn't know: no instant resolves.
		const zone = NY.map((l) =>
			l === "TZID:America/New_York"
				? "TZID:Custom/Odd"
				: l === "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU"
					? "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=SU;BYSETPOS=1"
					: l,
		);
		const tz = ";TZID=Custom/Odd";
		const stored = series(
			[`DTSTART${tz}:20261210T090000`, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=4"],
			[
				`RECURRENCE-ID;RANGE=THISANDFUTURE${tz}:20261211T090000`,
				`DTSTART${tz}:20261211T100000`,
				"DURATION:PT1H",
			],
			{ zones: zone },
		);
		for (const rid of [`${tz}:20261211T090000`, `${tz}:20261212T090000`]) {
			const r = applyIncoming(reply(rid), ANN, MINE, stored, noHistory());
			expect(r).toMatchObject({ action: "ignore", detail: "occurrence could not be resolved" });
		}
	});
});

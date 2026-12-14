// Regression tests for the round 15 review of calendar scheduling and bounds. Each block names the
// finding. Calendar cases run against the shipped WASM.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { namedStub } from "../src/account/stub";
import { BOUNDS_VERSION } from "../src/dav/handler";
import { applyIncoming, type History } from "../src/dav/scheduling";
import { icalExpand } from "../src/mailcore";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ANN = "ann@example.org";
const NY = ";TZID=America/New_York";
const PARIS = ";TZID=Europe/Paris";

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

const noHistory = (): History => ({ cancels: new Map(), replies: new Map() });
const starts = (ics: string) =>
	icalExpand(ics, -8.64e15, 8.64e15).instances.map((i) => [i.start, i.end - i.start, i.rid]);
const who = [`ORGANIZER:mailto:${ME}`, `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ANN}`];

function reply(rid: string) {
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
		{ method: "REPLY" },
	);
}

function series(master: string[], range: string[], zones: string[] = []) {
	return cal(
		[
			["UID:r", "DTSTAMP:20261201T000000Z", ...master, ...who],
			...(range.length
				? [["UID:r", "DTSTAMP:20261202T000000Z", ...range, "SEQUENCE:1", ...who]]
				: []),
		],
		{ zones },
	);
}

describe("round 15: a range split keeps later occurrences (Codex P2 scheduling.ts:933,:948)", () => {
	const cases = [
		{
			name: "New York 00:30-02:30 across the fall-back",
			stored: series(
				[`DTSTART${NY}:20261029T003000`, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=6"],
				[
					`RECURRENCE-ID;RANGE=THISANDFUTURE${NY}:20261031T003000`,
					`DTSTART${NY}:20261031T003000`,
					`DTEND${NY}:20261031T023000`,
				],
			),
			rid: `${NY}:20261031T003000`,
			// Two hours each, though Nov 1 00:30-02:30 local is three.
			check: (before: (number | null)[][]) => expect(before[3]?.[1]).toBe(2 * 3600_000),
		},
		{
			name: "Paris across the spring-forward",
			stored: series(
				[`DTSTART${PARIS}:20270326T023000`, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=6"],
				[
					"RECURRENCE-ID;RANGE=THISANDFUTURE:20270328T013000Z",
					`DTSTART${PARIS}:20270328T113000`,
					"DURATION:PT1H",
				],
			),
			rid: ":20270328T013000Z",
			check: (before: (number | null)[][]) =>
				expect(before[3]?.[0]).toBe(Date.UTC(2027, 2, 29, 8, 30)),
		},
	];
	for (const c of cases)
		it(`declines the split rather than move them (${c.name})`, () => {
			const before = starts(c.stored);
			c.check(before);
			const r = applyIncoming(reply(c.rid), ANN, MINE, c.stored, noHistory());
			expect(r).toMatchObject({
				action: "ignore",
				detail: "occurrence can't be answered without moving later ones",
			});
		});

	it("still splits a range whose later occurrences keep their times", () => {
		const stored = series(
			[`DTSTART${NY}:20270312T090000`, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=4"],
			[
				`RECURRENCE-ID;RANGE=THISANDFUTURE${NY}:20270313T090000`,
				`DTSTART${NY}:20270313T100000`,
				`DTEND${NY}:20270313T110000`,
			],
		);
		const before = starts(stored);
		const r = applyIncoming(reply(`${NY}:20270313T090000`), ANN, MINE, stored, noHistory());
		expect(r.action).toBe("update");
		expect(starts((r as { data: string }).data)).toEqual(before);
	});
});

describe("round 15: no override from a provisional expansion (Codex P2 scheduling.ts:984)", () => {
	// A UTC series with an RDATE in a zone whose STANDARD rule has BYSETPOS, which this server
	// doesn't follow: the RDATE is read as UTC and the expansion is never complete.
	const odd = [
		"BEGIN:VTIMEZONE",
		"TZID:Custom/Odd",
		"BEGIN:STANDARD",
		"DTSTART:19701101T020000",
		"RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=SU;BYSETPOS=1",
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
	const tz = ";TZID=Custom/Odd";
	const stored = series(
		["DTSTART:20261210T140000Z", "DURATION:PT1H", `RDATE${tz}:20261212T090000`],
		[],
		odd,
	);

	it("ignores a reply to an RDATE read provisionally", () => {
		const x = icalExpand(stored, -8.64e15, 8.64e15);
		expect(x.complete).toBe(false);
		// 09:00 at -05:00 is 14:00Z; the provisional reading gives 09:00Z.
		expect(x.instances.map((i) => i.rid)).toContain(Date.UTC(2026, 11, 12, 9));
		const r = applyIncoming(reply(":20261212T090000Z"), ANN, MINE, stored, noHistory());
		expect(r).toMatchObject({ action: "ignore", detail: "occurrence could not be resolved" });
	});

	it("materializes the same RDATE once the zone is followed", () => {
		const fixed = stored
			.replaceAll("Custom/Odd", "America/New_York")
			.replace("BYDAY=SU;BYSETPOS=1", "BYDAY=1SU");
		const r = applyIncoming(reply(":20261212T140000Z"), ANN, MINE, fixed, noHistory());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		expect(data).toContain("RECURRENCE-ID:20261212T140000Z\r\nDTSTART:20261212T140000Z\r\n");
	});
});

describe("round 15: bounds from the deployed math are rebuilt (Codex P2 handler.ts:173)", () => {
	type Internals = { bootstrap(): void };
	it("a store at bounds version 3 enqueues a rebuild from the start", async () => {
		expect(BOUNDS_VERSION).toBe(4);
		await runInDurableObject(namedStub(env, "r15-bounds"), async (instance, state) => {
			const sql = state.storage.sql;
			const live = instance as unknown as Internals;
			live.bootstrap();
			sql.exec(
				"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'cal', 'Cal', 1)",
			);
			sql.exec(
				"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, start_at, end_at, bounds_v) VALUES ('o1', 'c1', '1.ics', 'u1', ?, 1, 1, 0, 1, 3)",
				series(["DTSTART:20270301T100000Z", "DURATION:PT1H"], []),
			);
			// What production holds: rows and meta both at version 3, no rebuild pending.
			sql.exec("DELETE FROM job WHERE kind = 'davbounds'");
			sql.exec("UPDATE meta SET value = '3' WHERE key = 'dav_bounds_v'");
			expect(
				sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'dav_bounds_v'").one()
					.value,
			).toBe("3");
			live.bootstrap();
			expect(
				sql
					.exec<{ payload: string }>(
						"SELECT payload FROM job WHERE kind = 'davbounds' AND state = 'pending'",
					)
					.toArray()
					.map((j) => JSON.parse(j.payload)),
			).toEqual([{ after: "", v: 4 }]);
		});
	});
});

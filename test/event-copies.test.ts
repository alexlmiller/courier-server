import { describe, expect, it } from "vitest";
import { normalTitle, withoutCopies } from "../src/dav/dedup";

function ev(o: {
	uid: string;
	start?: string;
	end?: string;
	title?: string;
	people?: string[];
	extra?: string[];
}): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"BEGIN:VEVENT",
		`UID:${o.uid}`,
		`DTSTART:${o.start ?? "20261210T170000Z"}`,
		`DTEND:${o.end ?? "20261210T180000Z"}`,
		`SUMMARY:${o.title ?? "Planning"}`,
		...(o.people ?? []).map((p) => `ATTENDEE:mailto:${p}`),
		...(o.extra ?? []),
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const item = (calendar: string, name: string, ics: string) => ({ calendar, name, ics });

describe("copies of one meeting", () => {
	it("normalizes titles", () => {
		expect(normalTitle("  Re: Invitation:  Team   Sync ")).toBe("team sync");
	});

	it("lists a meeting once by UID, by title, and by guests with a contained title", () => {
		const out = withoutCopies([
			item("default", "a.ics", ev({ uid: "u1" })),
			item("family", "a2.ics", ev({ uid: "u1", title: "Busy" })),
			item(
				"default",
				"b.ics",
				ev({ uid: "u2", start: "20261211T170000Z", end: "20261211T180000Z", title: "Dinner" }),
			),
			item(
				"family",
				"b2.ics",
				ev({ uid: "x9", start: "20261211T170000Z", end: "20261211T180000Z", title: "dinner " }),
			),
			item(
				"default",
				"c.ics",
				ev({
					uid: "u3",
					start: "20261212T170000Z",
					end: "20261212T180000Z",
					title: "Sync",
					people: ["bo@example.org"],
				}),
			),
			item(
				"team",
				"c2.ics",
				ev({
					uid: "y1",
					start: "20261212T170000Z",
					end: "20261212T180000Z",
					title: "Weekly sync with Bo",
					people: ["BO@example.org"],
				}),
			),
		]);
		expect(out.map((o) => o.name)).toEqual(["a.ics", "b.ics", "c.ics"]);
		expect(out.map((o) => o.calendars)).toEqual([
			["default", "family"],
			["default", "family"],
			["default", "team"],
		]);
	});

	it("keeps what only looks alike", () => {
		const out = withoutCopies([
			item("default", "a.ics", ev({ uid: "u1" })),
			// The same calendar never groups.
			item("default", "a2.ics", ev({ uid: "u7" })),
			// Another time, another length, another title without shared guests.
			item(
				"family",
				"b.ics",
				ev({ uid: "u2", start: "20261210T180000Z", end: "20261210T190000Z" }),
			),
			item("family", "c.ics", ev({ uid: "u3", end: "20261210T183000Z" })),
			item("family", "d.ics", ev({ uid: "u4", title: "Planning offsite" })),
			// Cancelled copies group only by UID.
			item("family", "e.ics", ev({ uid: "u5", extra: ["STATUS:CANCELLED"] })),
		]);
		expect(out).toHaveLength(6);
	});

	it("keeps a series that is only partly copied, and drops one that is wholly copied", () => {
		const two = [
			"BEGIN:VCALENDAR",
			"BEGIN:VEVENT",
			"UID:s1",
			"DTSTART:20261210T170000Z",
			"DTEND:20261210T180000Z",
			"SUMMARY:Standup",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:s1",
			"DTSTART:20261211T170000Z",
			"DTEND:20261211T180000Z",
			"SUMMARY:Standup",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const one = ev({ uid: "other", title: "standup" });
		expect(
			withoutCopies([item("default", "one.ics", one), item("team", "two.ics", two)]),
		).toHaveLength(2);
		const out = withoutCopies([item("team", "two.ics", two), item("default", "one.ics", one)]);
		expect(out).toHaveLength(1);
		expect(out[0]?.calendars).toEqual(["team", "default"]);
		expect(
			withoutCopies([
				{ ...item("team", "two.ics", two), incomplete: true as const },
				item("default", "one.ics", one),
			]),
		).toHaveLength(2);
	});
});

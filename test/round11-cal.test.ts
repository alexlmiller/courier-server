// Regression tests for the round 11 review of calendar math, CalDAV queries, scheduling and iMIP.
// Each block names the finding. Calendar cases run against the shipped WASM.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { DavHandler, type DavResponse } from "../src/dav/handler";
import { runImipIn, runItipOut } from "../src/dav/imip";
import { applyIncoming, type History, schedulePut } from "../src/dav/scheduling";
import { insertEmail } from "../src/jmap/mail";
import { icalBounds, icalExpand, parseEmail } from "../src/mailcore";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ORG = "org@example.org";
const CAL = "/dav/calendars/alex/default/";
const H = 3_600_000;

function cal(items: string[][], opts: { method?: string; tz?: string[]; kind?: string } = {}) {
	const kind = opts.kind ?? "VEVENT";
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		...(opts.tz ?? []),
		...items.flatMap((c) => [`BEGIN:${kind}`, ...c, `END:${kind}`]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const all = (ics: string) => icalExpand(ics, -8.64e15, 8.64e15);

async function withDav(
	name: string,
	fn: (c: {
		store: Store;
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
			put: (path, body) =>
				h.handle({ method: "PUT", path, headers: { "content-type": "text/calendar" }, body }),
			report: (body) => h.handle({ method: "REPORT", path: CAL, headers: { depth: "1" }, body }),
		});
	});
}

const query = (comp: string, start: string, end: string) =>
	`<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${comp}"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

describe("round 11: RANGE=THISANDFUTURE (Codex P1-7)", () => {
	it("moves every later occurrence, with the new length", () => {
		const nine = Date.UTC(2026, 11, 10, 9);
		const ics = cal([
			[
				"UID:t",
				"DTSTAMP:20260101T000000Z",
				"DTSTART:20261210T090000Z",
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;COUNT=4",
			],
			[
				"UID:t",
				"DTSTAMP:20260101T000000Z",
				"RECURRENCE-ID;RANGE=THISANDFUTURE:20261211T090000Z",
				"DTSTART:20261211T110000Z",
				"DURATION:PT2H",
			],
		]);
		const out = all(ics);
		expect(out.complete).toBe(true);
		expect(out.instances.map((i) => [(i.start - nine) / H, (i.end - i.start) / H])).toEqual([
			[0, 1],
			[26, 2],
			[50, 2],
			[74, 2],
		]);
	});
});

describe("round 11: time math (Codex P2, agy P2-5, P2-6)", () => {
	it("applies a single event's EXDATE", () => {
		const ics = cal([
			["UID:x", "DTSTAMP:20260101T000000Z", "DTSTART:20261210T090000Z", "EXDATE:20261210T090000Z"],
		]);
		expect(all(ics).instances).toEqual([]);
	});

	it("reads a TZID by the object's VTIMEZONE, not its name", () => {
		const tz = [
			"BEGIN:VTIMEZONE",
			"TZID:America/New_York",
			"BEGIN:STANDARD",
			"DTSTART:19700101T000000",
			"TZOFFSETFROM:-0500",
			"TZOFFSETTO:-0500",
			"END:STANDARD",
			"END:VTIMEZONE",
		];
		const ics = cal(
			[["UID:z", "DTSTAMP:20260101T000000Z", "DTSTART;TZID=America/New_York:20260701T120000"]],
			{ tz },
		);
		expect(all(ics).instances[0]?.start).toBe(Date.UTC(2026, 6, 1, 17));
	});

	it("adds DURATION days in local time", () => {
		const ics = cal([
			[
				"UID:d",
				"DTSTAMP:20260101T000000Z",
				"DTSTART;TZID=America/New_York:20270313T120000",
				"DURATION:P1D",
			],
		]);
		const [i] = all(ics).instances;
		expect(i && (i.end - i.start) / H).toBe(23);
	});

	it("leaves the start open when the budget never reached a series' first kept occurrence", () => {
		const ics = cal([
			[
				"UID:m",
				"DTSTAMP:20260101T000000Z",
				"DTSTART:20260101T000000Z",
				"DURATION:PT30S",
				"RRULE:FREQ=MINUTELY",
			],
			[
				"UID:n",
				"DTSTAMP:20260101T000000Z",
				"DTSTART:20200101T000000Z",
				"RRULE:FREQ=DAILY;COUNT=3",
				"EXDATE:20200101T000000Z",
			],
		]);
		expect(icalBounds(ics).start).toBeNull();
	});
});

describe("round 11: DUE-only VTODO and override-only edges (Codex P2, agy P3-7)", () => {
	it("bounds a VTODO with only DUE, so a disjoint range doesn't match it", async () => {
		await withDav("r11-due", ({ put, report }) => {
			const body = cal([["UID:due", "DTSTAMP:20260101T000000Z", "DUE:20270301T100000Z"]], {
				kind: "VTODO",
			});
			expect(put(`${CAL}due.ics`, body).status).toBe(201);
			expect(report(query("VTODO", "20270401T000000Z", "20270402T000000Z")).body).not.toContain(
				"due.ics",
			);
			expect(report(query("VTODO", "20270301T000000Z", "20270302T000000Z")).body).toContain(
				"due.ics",
			);
			// A VTODO with neither DTSTART nor DUE still matches any range.
			const open = cal([["UID:open", "DTSTAMP:20260101T000000Z"]], { kind: "VTODO" });
			expect(put(`${CAL}open.ics`, open).status).toBe(201);
			expect(report(query("VTODO", "20270401T000000Z", "20270402T000000Z")).body).toContain(
				"open.ics",
			);
		});
	});

	it("matches overrides whose last is zero-length at the range start", async () => {
		await withDav("r11-overrides", ({ put, report }) => {
			const body = cal([
				[
					"UID:o",
					"DTSTAMP:20260101T000000Z",
					"RECURRENCE-ID:20270301T100000Z",
					"DTSTART:20270301T100000Z",
					"DURATION:PT1H",
				],
				[
					"UID:o",
					"DTSTAMP:20260101T000000Z",
					"RECURRENCE-ID:20270302T100000Z",
					"DTSTART:20270302T100000Z",
				],
			]);
			expect(put(`${CAL}o.ics`, body).status).toBe(201);
			expect(report(query("VEVENT", "20270302T100000Z", "20270303T000000Z")).body).toContain(
				"o.ics",
			);
			// A single event ending at the range start still doesn't.
			const one = cal([
				["UID:one", "DTSTAMP:20260101T000000Z", "DTSTART:20270305T090000Z", "DURATION:PT1H"],
			]);
			expect(put(`${CAL}one.ics`, one).status).toBe(201);
			expect(report(query("VEVENT", "20270305T100000Z", "20270306T000000Z")).body).not.toContain(
				"one.ics",
			);
		});
	});
});

describe("round 11: scheduling (Codex P1-8, agy P2-7, P3-7)", () => {
	const noHistory = (): History => ({ cancels: new Map(), replies: new Map() });
	const zone = (offset: string) => [
		"BEGIN:VTIMEZONE",
		"TZID:Office",
		"BEGIN:STANDARD",
		"DTSTART:19700101T000000",
		`TZOFFSETFROM:${offset}`,
		`TZOFFSETTO:${offset}`,
		"END:STANDARD",
		"END:VTIMEZONE",
	];
	const master = (extra: string[] = []) => [
		"UID:s-1",
		"DTSTAMP:20261201T000000Z",
		"DTSTART;TZID=Office:20270301T110000",
		"DURATION:PT1H",
		"RRULE:FREQ=DAILY;COUNT=5",
		"SEQUENCE:0",
		`ORGANIZER:mailto:${ORG}`,
		`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
		...extra,
	];

	it("keeps an occurrence canceled when a delayed REQUEST redefines its zone", () => {
		const stored = cal([master()], { tz: zone("+0100") });
		const history = noHistory();
		// The CANCEL named 11:00 Office, +0100: 10:00Z.
		history.cancels.set("20270302T100000Z", { seq: 1, dtstamp: "20261202T000000Z" });
		const delayed = cal(
			[
				[
					"UID:s-1",
					"DTSTAMP:20261201T000000Z",
					"RECURRENCE-ID;TZID=Office:20270302T110000",
					"DTSTART;TZID=Office:20270302T120000",
					"DURATION:PT1H",
					"SEQUENCE:0",
					`ORGANIZER:mailto:${ORG}`,
					`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
				],
			],
			{ method: "REQUEST", tz: zone("+0200") },
		);
		expect(applyIncoming(delayed, ORG, MINE, stored, history)).toMatchObject({
			action: "ignore",
			detail: "older than a CANCEL",
		});
	});

	it("excludes a remembered CANCEL only when the message doesn't override that occurrence", () => {
		const history = noHistory();
		history.cancels.set("20270302T100000Z", { seq: 0, dtstamp: "20261202T000000Z" });
		const stored = cal([
			[
				"UID:s-1",
				"DTSTAMP:20261201T000000Z",
				"RECURRENCE-ID:20270304T100000Z",
				"DTSTART:20270304T120000Z",
				"SEQUENCE:0",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`,
			],
		]);
		const override = [
			"UID:s-1",
			"DTSTAMP:20261203T000000Z",
			"RECURRENCE-ID;TZID=Office:20270302T110000",
			"DTSTART;TZID=Office:20270302T150000",
			"DURATION:PT1H",
			"SEQUENCE:1",
			`ORGANIZER:mailto:${ORG}`,
			`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
		];
		const r = applyIncoming(
			cal([master(), override], { method: "REQUEST", tz: zone("+0100") }),
			ORG,
			MINE,
			stored,
			history,
		);
		expect(r.action).toBe("update");
		expect((r as { data: string }).data).not.toContain("EXDATE");
	});

	it("names our answer in a forced REPLY that changes nothing", () => {
		const v1 = cal([master()], { tz: zone("+0100") });
		const v2 = v1.replace(
			`ORGANIZER:mailto:${ORG}`,
			`ORGANIZER;SCHEDULE-FORCE-SEND=REPLY:mailto:${ORG}`,
		);
		const out = schedulePut(v1, v2, MINE, Date.UTC(2026, 11, 5));
		expect(out.messages.map((m) => [m.method, m.partstat])).toEqual([["REPLY", "ACCEPTED"]]);
	});

	it("drops a recurring VTODO's DUE when it makes an override for a reply", () => {
		const todo = [
			"UID:todo-1",
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20270301T100000Z",
			"DUE:20270301T120000Z",
			"RRULE:FREQ=DAILY;COUNT=3",
			"SEQUENCE:0",
			`ORGANIZER:mailto:${ME}`,
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ann@example.org",
		];
		const stored = cal([todo], { kind: "VTODO" });
		const reply = cal(
			[
				[
					"UID:todo-1",
					"DTSTAMP:20261202T000000Z",
					"RECURRENCE-ID:20270302T100000Z",
					"SEQUENCE:0",
					`ORGANIZER:mailto:${ME}`,
					"ATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@example.org",
				],
			],
			{ method: "REPLY", kind: "VTODO" },
		);
		const r = applyIncoming(reply, "ann@example.org", MINE, stored, noHistory());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		const override = data.slice(data.indexOf("RECURRENCE-ID"));
		expect(override).not.toContain("DUE:");
		const occurrence = all(data).instances.find((i) => i.rid === Date.UTC(2027, 2, 2, 10));
		expect(occurrence && (occurrence.end - occurrence.start) / H).toBe(2);
	});
});

describe("round 11: iMIP blobs and rows (agy P3-7)", () => {
	it("records the blob of an iTIP message another run already queued", async () => {
		await runInDurableObject(namedStub(env, "r11-itip"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			state.storage.sql.exec(
				"INSERT INTO identity (id, name, email) VALUES ('i1', 'Alex', 'alex@household.test')",
			);
			state.storage.sql.exec(
				"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, summary, ics, state, created_at) VALUES ('t1', 'out', 'REQUEST', 'u', 'alex@household.test', ?, 'x', 'BEGIN:VCALENDAR', 'pending', 0)",
				JSON.stringify(["ann@example.org"]),
			);
			// The other run finishes while this one writes its blob.
			const bucket = {
				put: async (...args: Parameters<R2Bucket["put"]>) => {
					state.storage.sql.exec("UPDATE itip_message SET state = 'queued' WHERE id = 't1'");
					return env.BLOBS.put(...args);
				},
			} as unknown as R2Bucket;
			await runItipOut({ store, bucket, domain: "household.test", sendEnabled: true }, "t1");
			expect(state.storage.sql.exec("SELECT 1 FROM outbox").toArray()).toHaveLength(0);
			expect(state.storage.sql.exec("SELECT 1 FROM gc_candidate").toArray()).toHaveLength(1);
		});
	});

	it("stops when the Email is destroyed while its message is read", async () => {
		await runInDurableObject(namedStub(env, "r11-imip"), async (_i, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, "alex");
			const ics = cal(
				[
					[
						"UID:gone",
						"DTSTAMP:20261201T000000Z",
						"DTSTART:20261210T100000Z",
						`ORGANIZER:mailto:${ORG}`,
						`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
					],
				],
				{ method: "REQUEST" },
			);
			const raw = new TextEncoder().encode(
				[
					"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=example.org",
					`From: <${ORG}>`,
					`To: ${ME}`,
					"Subject: Invite",
					"Content-Type: text/calendar; method=REQUEST; charset=utf-8",
					"",
					ics,
				].join("\r\n"),
			);
			const blobId = await writeBlob(env.BLOBS, raw);
			const emailId = store.tx(() =>
				insertEmail(store, {
					blobId,
					receiptId: null,
					parsed: parseEmail(raw),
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
			expect(state.storage.sql.exec("SELECT 1 FROM dav_object").toArray()).toHaveLength(0);
		});
	});
});

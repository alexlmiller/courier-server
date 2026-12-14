// Regression tests for the round 9 review of ingest, mailcore's calendar math, DAV and
// scheduling. Each block names the finding.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { migrate } from "../src/account/migrations";
import { trustedAuthResults } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { DavHandler, type DavResponse, parseIf } from "../src/dav/handler";
import { address } from "../src/dav/ical";
import { applyIncoming, schedulePut } from "../src/dav/scheduling";
import { cardFilter } from "../src/dav/vcard";
import { parseXml } from "../src/dav/xml";
import { acceptMessage } from "../src/ingest/accept";
import { contentHash, MAX_HASHED_HEADER } from "../src/ingest/dedupe";
import { handleIngestBatch } from "../src/ingest/queue";
import type { IngestMessage } from "../src/ingest/types";
import { icalBounds, icalExpand } from "../src/mailcore";
import { anchors } from "../src/push/links";
import { ulid } from "../src/util/ids";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ORG = "org@example.org";
const CAL = "/dav/calendars/alex/default/";

interface Ctx {
	h: DavHandler;
	sql: SqlStorage;
	put(path: string, body: string, headers?: Record<string, string>): DavResponse;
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
			sql: state.storage.sql,
			req,
			put: (path, body, headers = {}) =>
				req("PUT", path, body, { "content-type": "text/calendar", ...headers }),
		});
	});
}

function cal(lines: string[], opts: { method?: string; tz?: string[]; more?: string[][] } = {}) {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		...(opts.tz ?? []),
		"BEGIN:VEVENT",
		...lines,
		"END:VEVENT",
		...(opts.more ?? []).flatMap((c) => ["BEGIN:VEVENT", ...c, "END:VEVENT"]),
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

describe("round 9: Authentication-Results tokenizer (Codex P1-6, agy P3-3)", () => {
	const head = (v: string) => ({ headers: [["Authentication-Results", v]] as [string, string][] });

	it("ends on an unmatched ')' instead of looping", () => {
		expect(trustedAuthResults(head("mx.cloudflare.net; dmarc=pass ) header.from=a.example"))).toBe(
			null,
		);
		expect(trustedAuthResults(head(")"))).toBe(null);
		expect(
			trustedAuthResults(head("mx.cloudflare.net; dmarc=pass (ok) header.from=a.example"))?.dmarc,
		).toBe("pass");
	});

	it("doesn't resynchronize on an unquoted '=' inside a value", () => {
		const r = trustedAuthResults(
			head("mx.cloudflare.net; dmarc=fail policy.x=a=header.p=none header.from=a.example"),
		);
		expect(r?.dmarc).toBe("fail");
		expect(r?.dmarcPolicy).toBeNull();
		expect(r?.headerFrom).toBeNull();
		const ok = trustedAuthResults(
			head("mx.cloudflare.net; dmarc=fail header.p=reject header.from=a.example"),
		);
		expect(ok).toMatchObject({ dmarcPolicy: "reject", headerFrom: "a.example" });
	});
});

describe("round 9: inbound memory (agy P1-5)", () => {
	it("hashes a header block past the cap as raw bytes", async () => {
		const raw = new TextEncoder().encode(`X-A: ${"a".repeat(MAX_HASHED_HEADER + 10)}`);
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
		const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
		expect(await contentHash(raw)).toBe(hex);
		// A normal message still drops transit headers.
		const enc = new TextEncoder();
		expect(await contentHash(enc.encode("Received: x\r\nSubject: s\r\n\r\nbody"))).toBe(
			await contentHash(enc.encode("Received: y\r\nSubject: s\r\n\r\nbody")),
		);
	});
});

describe("round 9: calendar math in the shipped WASM (Codex P2 cal.rs, agy P1-11)", () => {
	const ev = (lines: string[]) =>
		cal(["UID:e", "DTSTAMP:20260101T000000Z", ...lines]).replace(/\r\n$/, "\r\n");
	const all = (ics: string) => icalExpand(ics, -8.64e15, 8.64e15);

	it("gives a DTSTART-only DATE-TIME event zero length", () => {
		const at = Date.UTC(2026, 11, 10, 9);
		expect(icalBounds(ev(["DTSTART:20261210T090000Z"]))).toEqual({ start: at, end: at });
		expect(all(ev(["DTSTART:20261210T090000Z"])).instances).toEqual([
			{ start: at, end: at, rid: null },
		]);
	});

	it("compares UNTIL as an instant in the start's zone", () => {
		// 09:00 Berlin is 08:00Z, so UNTIL 08:00Z on Dec 9 includes Dec 9.
		const berlin = all(
			ev([
				"DTSTART;TZID=Europe/Berlin:20261207T090000",
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;UNTIL=20261209T080000Z",
			]),
		);
		expect(berlin.instances.map((i) => i.start)).toEqual([
			Date.UTC(2026, 11, 7, 8),
			Date.UTC(2026, 11, 8, 8),
			Date.UTC(2026, 11, 9, 8),
		]);
		const tokyo = all(
			ev([
				"DTSTART;TZID=Asia/Tokyo:20261102T090000",
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;UNTIL=20261102T000000Z",
			]),
		);
		expect(tokyo.instances.map((i) => i.start)).toEqual([Date.UTC(2026, 10, 2, 0)]);
		const denver = all(
			ev([
				"DTSTART;TZID=America/Denver:20261102T090000",
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;UNTIL=20261104T100000Z",
			]),
		);
		expect(denver.instances.map((i) => i.start)).toEqual([
			Date.UTC(2026, 10, 2, 16),
			Date.UTC(2026, 10, 3, 16),
		]);
	});

	it("resolves skipped and repeated local times (RFC 5545 section 3.3.5)", () => {
		const fall = all(
			ev(["DTSTART;TZID=America/New_York:20261101T013000", "DURATION:PT30M"]),
		).instances;
		expect(fall.map((i) => i.start)).toEqual([Date.UTC(2026, 10, 1, 5, 30)]);
		const spring = all(
			ev([
				"DTSTART;TZID=America/New_York:20270314T023000",
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;COUNT=2",
			]),
		).instances;
		expect(spring.map((i) => i.start)).toEqual([
			Date.UTC(2027, 2, 14, 7, 30),
			Date.UTC(2027, 2, 15, 6, 30),
		]);
	});

	it("counts a VTODO's DUE in its length", () => {
		const todo = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VTODO",
			"UID:t",
			"DTSTAMP:20260101T000000Z",
			"DTSTART;TZID=Europe/Berlin:20261207T090000",
			"DUE:20261207T100000Z",
			"END:VTODO",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const [i] = all(todo).instances;
		expect(i && i.end - i.start).toBe(2 * 3600_000);
	});

	it("refuses impossible and costly rules", () => {
		for (const rule of [
			"FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
			"FREQ=HOURLY;BYMONTH=2;BYMONTHDAY=29;BYMINUTE=0",
		])
			expect(() => icalBounds(ev(["DTSTART:20260101T000000Z", `RRULE:${rule}`]))).toThrow();
	});
});

describe("round 9: an expansion mailcore refuses is incomplete (Codex P2 handler.ts:1419)", () => {
	it("answers max-instances over DAV and marks the MCP event incomplete", async () => {
		await withDav("r9-refused", ({ h, put, req }) => {
			const body = cal([
				"UID:feb30",
				"DTSTAMP:20260101T000000Z",
				"DTSTART:20270101T090000Z",
				"DURATION:PT1H",
				"RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
			]);
			expect(put(`${CAL}feb30.ics`, body).status).toBe(201);
			const r = req(
				"REPORT",
				CAL,
				`<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data><c:expand start="20270101T000000Z" end="20280101T000000Z"/></c:calendar-data></d:prop><d:href>${CAL}feb30.ics</d:href></c:calendar-multiget>`,
				{ depth: "1" },
			);
			expect(r.body).toMatch(/403 Forbidden<\/d:status><d:error><c:max-instances\/>/);
			const events = h.events(Date.UTC(2027, 0, 1), Date.UTC(2028, 0, 1));
			expect(events).toHaveLength(1);
			expect(events[0]?.incomplete).toBe(true);
		});
	});
});

describe("round 9: scheduling (agy P1-10, P2-16, P2-18, P2-19, Codex P2 scheduling.ts)", () => {
	const series = (tz: string[] = [], start = "DTSTART:20270301T100000Z") =>
		cal(
			[
				"UID:s-1",
				"DTSTAMP:20261201T000000Z",
				start,
				"DURATION:PT1H",
				"RRULE:FREQ=DAILY;COUNT=5",
				"SUMMARY:Daily",
				"SEQUENCE:0",
				`ORGANIZER:mailto:${ME}`,
				"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bo@example.org",
			],
			{ tz },
		);
	const reply = (rid: string, stamp: string, partstat: string) => [
		"UID:s-1",
		`DTSTAMP:${stamp}`,
		rid,
		"SEQUENCE:0",
		`ORGANIZER:mailto:${ME}`,
		`ATTENDEE;PARTSTAT=${partstat}:mailto:bo@example.org`,
	];
	/** A zone named only by the stored object; mailcore finds it through X-LIC-LOCATION. */
	const CUSTOM = [
		"BEGIN:VTIMEZONE",
		"TZID:Custom/Office",
		"X-LIC-LOCATION:Europe/Berlin",
		"BEGIN:STANDARD",
		"DTSTART:19700101T000000",
		"TZOFFSETFROM:+0100",
		"TZOFFSETTO:+0100",
		"END:STANDARD",
		"END:VTIMEZONE",
	];

	it("resolves a RECURRENCE-ID against the calendar that defines its zone", () => {
		const stored = series(CUSTOM, "DTSTART;TZID=Custom/Office:20270301T110000");
		const [first, ...rest] = reply(
			"RECURRENCE-ID;TZID=Custom/Office:20270302T110000",
			"20261202T000000Z",
			"DECLINED",
		);
		const msg = cal([first as string, ...rest], { method: "REPLY" });
		const r = applyIncoming(msg, "bo@example.org", MINE, stored);
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		expect(data).toContain("RECURRENCE-ID;TZID=Custom/Office:20270302T110000");
		expect(data).toContain("PARTSTAT=DECLINED");
	});

	it("writes a materialized override in UTC when the stored object lacks the zone", () => {
		const berlin = [
			"BEGIN:VTIMEZONE",
			"TZID:Europe/Berlin",
			"BEGIN:STANDARD",
			"DTSTART:19700101T000000",
			"TZOFFSETFROM:+0100",
			"TZOFFSETTO:+0100",
			"END:STANDARD",
			"END:VTIMEZONE",
		];
		const msg = cal(
			reply("RECURRENCE-ID;TZID=Europe/Berlin:20270302T110000", "20261202T000000Z", "DECLINED"),
			{ method: "REPLY", tz: berlin },
		);
		const data = (applyIncoming(msg, "bo@example.org", MINE, series()) as { data: string }).data;
		expect(data).toContain("RECURRENCE-ID:20270302T100000Z");
		expect(data).not.toContain("TZID=Europe/Berlin");
	});

	it("applies the newest of two answers for one occurrence in one REPLY", () => {
		const rid = "RECURRENCE-ID:20270302T100000Z";
		const msg = cal(reply(rid, "20261203T000000Z", "ACCEPTED"), {
			method: "REPLY",
			more: [reply(rid, "20261202T000000Z", "DECLINED")],
		});
		const r = applyIncoming(msg, "bo@example.org", MINE, series());
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		expect(data).toContain("PARTSTAT=ACCEPTED");
		expect(data).not.toContain("PARTSTAT=DECLINED");
		expect((r as { applied: unknown[] }).applied).toHaveLength(1);
	});

	it("refuses a message with too many VTIMEZONEs", () => {
		const zones = Array.from({ length: 51 }, (_, i) => [
			"BEGIN:VTIMEZONE",
			`TZID:Z${i}`,
			"BEGIN:STANDARD",
			"DTSTART:19700101T000000",
			"TZOFFSETFROM:+0000",
			"TZOFFSETTO:+0000",
			"END:STANDARD",
			"END:VTIMEZONE",
		]).flat();
		const msg = cal(reply("RECURRENCE-ID:20270302T100000Z", "20261202T000000Z", "ACCEPTED"), {
			method: "REPLY",
			tz: zones,
		});
		expect(applyIncoming(msg, "bo@example.org", MINE, series())).toMatchObject({
			action: "ignore",
		});
	});

	it("sends a forced REQUEST once and stores the event without SCHEDULE-FORCE-SEND", () => {
		const v1 = series();
		const v2 = v1.replace(
			"ATTENDEE;PARTSTAT=NEEDS-ACTION",
			"ATTENDEE;SCHEDULE-FORCE-SEND=REQUEST;PARTSTAT=NEEDS-ACTION",
		);
		const out = schedulePut(v1, v2, MINE, Date.UTC(2026, 11, 5));
		expect(out.messages.map((m) => m.method)).toEqual(["REQUEST"]);
		expect(out.data).not.toContain("SCHEDULE-FORCE-SEND");
		expect(schedulePut(out.data, out.data, MINE, Date.UTC(2026, 11, 6)).messages).toEqual([]);
	});

	it("unescapes SUMMARY in one pass", () => {
		const v = series().replace("SUMMARY:Daily", "SUMMARY:a\\\\nb\\, c\\nd");
		const [m] = schedulePut(null, v, MINE, Date.UTC(2026, 11, 5)).messages;
		expect(m?.summary).toBe("a\\nb, c d");
	});
});

describe("round 9: iMIP queued before deploy (Codex P2 imip.ts:172)", () => {
	const stub = () => env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));

	it("parses a legacy stored message again before authenticating it", async () => {
		const ics = cal(
			[
				"UID:legacy-1",
				"DTSTAMP:20261201T000000Z",
				"DTSTART:20261210T170000Z",
				"DTEND:20261210T180000Z",
				"SUMMARY:Legacy",
				"SEQUENCE:0",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
			],
			{ method: "REQUEST" },
		);
		const raw = new TextEncoder().encode(
			[
				"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=example.org",
				`From: Org <${ORG}>`,
				`To: ${ME}`,
				"Subject: Invitation",
				"Message-ID: <legacy-1@example.org>",
				"Date: Sat, 05 Dec 2026 10:00:00 +0000",
				"MIME-Version: 1.0",
				"Content-Type: text/calendar; method=REQUEST; charset=UTF-8",
				"",
				ics.trimEnd(),
				"",
			].join("\r\n"),
		);
		const rec = await acceptMessage(env, raw, {
			mailFrom: ORG,
			rcptTo: ME,
			source: "test",
			authResults: null,
			forwardTo: null,
		});
		await handleIngestBatch(
			{
				queue: "cf-mail-ingest",
				messages: [
					{
						id: rec.receiptId,
						timestamp: new Date(),
						attempts: 1,
						body: { receiptId: rec.receiptId, accountId: "alex" } satisfies IngestMessage,
						ack() {},
						retry() {},
					},
				],
			} as unknown as MessageBatch<IngestMessage>,
			env,
			{} as ExecutionContext,
		);
		for (let i = 0; i < 3; i++) {
			await runInDurableObject(stub(), async (_i: AccountDO, state) => {
				// As stored by the parser before round 8.
				state.storage.sql.exec(
					"UPDATE email SET parsed = json_remove(parsed, '$.fromCount', '$.headersTruncated')",
				);
				state.storage.sql.exec("UPDATE job SET due_at = 0 WHERE state = 'pending'");
				await state.storage.setAlarm(Date.now());
			});
			await runDurableObjectAlarm(stub());
		}
		const rows = await runInDurableObject(stub(), async (_i: AccountDO, state) =>
			state.storage.sql
				.exec<{ state: string; detail: string | null }>(
					"SELECT state, detail FROM itip_message WHERE direction = 'in'",
				)
				.toArray(),
		);
		expect(rows.map((r) => r.state)).toEqual(["applied"]);
	});
});

describe("round 9: DAV conditions and filters (Codex P2 handler.ts:195, agy P2-17, P3-4)", () => {
	const simple = (uid: string) =>
		cal([
			`UID:${uid}`,
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20270301T100000Z",
			"DTEND:20270301T110000Z",
		]);

	it("compares If-None-Match weakly and If-Match strongly", async () => {
		await withDav("r9-weak", ({ put, req }) => {
			const path = `${CAL}w-1.ics`;
			expect(put(path, simple("w-1")).status).toBe(201);
			const etag = req("GET", path).headers.etag as string;
			expect(put(path, simple("w-1"), { "if-none-match": `W/${etag}` }).status).toBe(412);
			expect(put(path, simple("w-1"), { "if-match": `W/${etag}` }).status).toBe(412);
			expect(put(path, simple("w-1"), { "if-match": etag }).status).toBe(204);
		});
	});

	it("refuses an empty tag or state token in If", () => {
		expect(parseIf("(Not <>)")).toBeNull();
		expect(parseIf('<> (["a"])')).toBeNull();
		expect(parseIf("(Not <DAV:no-lock>)")).not.toBeNull();
	});

	it("applies If-Match and If-None-Match to PROPPATCH and MKCOL", async () => {
		await withDav("r9-cond", ({ req }) => {
			const patch =
				'<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop><d:displayname>New</d:displayname></d:prop></d:set></d:propertyupdate>';
			expect(req("PROPPATCH", CAL, patch, { "if-none-match": "*" }).status).toBe(412);
			expect(req("PROPPATCH", CAL, patch, { "if-match": '"x"' }).status).toBe(412);
			expect(req("PROPPATCH", CAL, patch, { "if-match": "*" }).status).toBe(207);
			const mk = "/dav/calendars/alex/r9-new/";
			expect(req("MKCALENDAR", mk, "", { "if-match": "*" }).status).toBe(412);
			expect(req("MKCALENDAR", mk, "", { "if-none-match": "*" }).status).toBe(201);
			expect(req("MKCALENDAR", mk, "", { "if-none-match": "*" }).status).toBe(412);
		});
	});

	it("matches the objects without a component for comp-filter is-not-defined", async () => {
		await withDav("r9-notdef", ({ put, req }) => {
			expect(put(`${CAL}e-1.ics`, simple("e-1")).status).toBe(201);
			const todo = [
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VTODO",
				"UID:t-1",
				"DTSTAMP:20261201T000000Z",
				"END:VTODO",
				"END:VCALENDAR",
				"",
			].join("\r\n");
			expect(put(`${CAL}t-1.ics`, todo).status).toBe(201);
			const r = req(
				"REPORT",
				CAL,
				'<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:is-not-defined/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>',
				{ depth: "1" },
			);
			expect(r.body).toContain("t-1.ics");
			expect(r.body).not.toContain("e-1.ics");
		});
	});

	it("keeps the newest of a legacy and a per-organizer CANCEL row", async () => {
		await withDav("r9-history", ({ h, sql }) => {
			for (const [sender, seq] of [
				[ORG, 1],
				["", 0],
			] as const)
				sql.exec(
					"INSERT INTO itip_revision (uid, sender, method, rid, sequence, dtstamp) VALUES ('h-1', ?, 'CANCEL', '', ?, '20261202T000000Z')",
					sender,
					seq,
				);
			const history = (
				h as unknown as {
					itipHistory(uid: string, s: string): { cancels: Map<string, { seq: number }> };
				}
			).itipHistory("h-1", ORG);
			expect(history.cancels.get("")?.seq).toBe(1);
		});
	});
});

describe("round 9: CardDAV param-filter (Codex P2 vcard.ts:280, agy P2-15)", () => {
	it("doesn't match a negated text-match when the parameter is absent", () => {
		const card = [
			"BEGIN:VCARD",
			"VERSION:3.0",
			"UID:p",
			"FN:P",
			"EMAIL:a@example.com",
			"END:VCARD",
			"",
		].join("\r\n");
		const filter = cardFilter(
			parseXml(
				'<c:filter xmlns:c="urn:ietf:params:xml:ns:carddav"><c:prop-filter name="EMAIL"><c:param-filter name="TYPE"><c:text-match negate-condition="yes">work</c:text-match></c:param-filter></c:prop-filter></c:filter>',
			),
		);
		expect(filter(card)).toBe(false);
		expect(filter(card.replace("EMAIL:", "EMAIL;TYPE=home:"))).toBe(true);
		expect(filter(card.replace("EMAIL:", "EMAIL;TYPE=work:"))).toBe(false);
	});
});

describe("round 9: minors (agy P3-3, P3-4)", () => {
	it("doesn't spend the anchor budget on article, aside or abbr", () => {
		const html = `${"<article></article><aside></aside><abbr></abbr>".repeat(1000)}<a href="https://example.com/login">Sign in</a>`;
		expect(anchors(html)).toEqual([{ href: "https://example.com/login", text: "Sign in" }]);
	});

	it("makes a well-formed ULID from a bad time", () => {
		expect(ulid(Number.NaN)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(ulid(Number.POSITIVE_INFINITY)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
	});

	it("accepts only a plain mailto address", () => {
		expect(address("mailto:a@example.com")).toBe("a@example.com");
		expect(address("mailto:nobody")).toBeNull();
		expect(address("mailto:a@example.com?subject=x")).toBeNull();
		expect(address("mailto:a@b@example.com")).toBeNull();
	});

	it("refuses an empty prefix namespace and malformed comments and PIs", () => {
		expect(() => parseXml('<p:a xmlns:p=""/>')).toThrow();
		expect(() => parseXml("<a><!---></a>")).toThrow();
		expect(() => parseXml("<a><?></a>")).toThrow();
		expect(parseXml('<?xml version="1.0"?><a><!-- c --></a>').name).toBe("a");
	});
});

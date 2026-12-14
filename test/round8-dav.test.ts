// Regression tests for the round 8 review of src/dav/. Each block names the finding.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { DavHandler, type DavResponse, parseIf, recurs } from "../src/dav/handler";
import { applyIncoming, schedulePut } from "../src/dav/scheduling";
import { cardFilter, readVCard } from "../src/dav/vcard";
import { parseXml, tag } from "../src/dav/xml";

const ME = "alex@household.test";
const MINE = new Set([ME]);
const ORG = "org@example.org";
const CAL = "/dav/calendars/alex/default/";

interface Ctx {
	h: DavHandler;
	/** The handler as the server (no actor), as incoming iMIP runs. */
	server: DavHandler;
	sql: SqlStorage;
	put(path: string, body: string, headers?: Record<string, string>): DavResponse;
	req(method: string, path: string, body?: string, headers?: Record<string, string>): DavResponse;
}

/** Runs `fn` against a fresh account object named `name`. */
async function withDav(name: string, fn: (c: Ctx) => void): Promise<void> {
	await runInDurableObject(namedStub(env, name), async (_i, state) => {
		migrate(state.storage);
		const store = new Store(state.storage, "alex");
		const h = new DavHandler(store.as("owner"), "alex", [ME]);
		const req = (method: string, path: string, body = "", headers: Record<string, string> = {}) =>
			h.handle({ method, path, headers, body });
		fn({
			h,
			server: new DavHandler(store, "alex", [ME]),
			sql: state.storage.sql,
			req,
			put: (path, body, headers = {}) =>
				req("PUT", path, body, { "content-type": "text/calendar", ...headers }),
		});
	});
}

function vevent(lines: string[], method?: string, extra: string[] = []): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(method ? [`METHOD:${method}`] : []),
		...extra,
		"BEGIN:VEVENT",
		...lines,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const simple = (uid: string, summary = "Plan") =>
	vevent([
		`UID:${uid}`,
		"DTSTAMP:20261201T000000Z",
		"DTSTART:20270301T100000Z",
		"DTEND:20270301T110000Z",
		`SUMMARY:${summary}`,
	]);

/** A REQUEST from ORG inviting us. */
const invite = (uid: string, more: string[] = [], seq = 0) =>
	vevent(
		[
			`UID:${uid}`,
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20270301T100000Z",
			"DTEND:20270301T110000Z",
			"SUMMARY:Invite",
			`SEQUENCE:${seq}`,
			`ORGANIZER:mailto:${ORG}`,
			`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
			...more,
		],
		"REQUEST",
	);

/** Europe/Berlin as sent, one hour ahead of UTC until late March. */
const PLUS1 = [
	"BEGIN:VTIMEZONE",
	"TZID:Europe/Berlin",
	"BEGIN:STANDARD",
	"DTSTART:19700101T000000",
	"TZOFFSETFROM:+0100",
	"TZOFFSETTO:+0100",
	"END:STANDARD",
	"END:VTIMEZONE",
];

describe("round 8: the WebDAV If header (finding 1)", () => {
	it("parses tagged and untagged lists and refuses malformed ones", () => {
		expect(parseIf('(["1-2"])')).toEqual([
			{ resource: null, conditions: [{ not: false, etag: '"1-2"' }] },
		]);
		expect(parseIf('<http://x/a> (Not <DAV:no-lock> ["e"]) (["f"])')).toHaveLength(2);
		expect(parseIf('(["a"]) <http://x/a> (["b"])')).toBeNull();
		expect(parseIf("garbage")).toBeNull();
		expect(parseIf("()")).toBeNull();
		expect(parseIf('(["unterminated)')).toBeNull();
	});

	it("refuses a stale conditional PUT and DELETE before writing", async () => {
		await withDav("r8-if", ({ req, put }) => {
			const path = `${CAL}if-1.ics`;
			expect(put(path, simple("if-1", "One")).status).toBe(201);
			const etag1 = req("GET", path).headers.etag as string;
			expect(put(path, simple("if-1", "Two"), { if: `([${etag1}])` }).status).toBe(204);
			const etag2 = req("GET", path).headers.etag as string;
			expect(etag2).not.toBe(etag1);
			// The stale writer loses, untagged or tagged.
			expect(put(path, simple("if-1", "Stale"), { if: `([${etag1}])` }).status).toBe(412);
			expect(
				put(path, simple("if-1", "Stale"), { if: `<https://mail.test${path}> ([${etag1}])` })
					.status,
			).toBe(412);
			expect(req("DELETE", path, "", { if: `([${etag1}])` }).status).toBe(412);
			expect(req("GET", path).body).toContain("SUMMARY:Two");
			// No locks: a state token never matches, its negation always does.
			expect(put(path, simple("if-1", "Lock"), { if: "(<urn:uuid:abc>)" }).status).toBe(412);
			expect(req("DELETE", path, "", { if: "garbage" }).status).toBe(400);
			expect(req("GET", path).body).toContain("SUMMARY:Two");
			expect(
				put(path, simple("if-1", "Three"), { if: `(Not <DAV:no-lock> [${etag2}])` }).status,
			).toBe(204);
			// If-None-Match on DELETE.
			const etag3 = req("GET", path).headers.etag as string;
			expect(req("DELETE", path, "", { "if-none-match": "*" }).status).toBe(412);
			expect(req("DELETE", path, "", { "if-none-match": etag3 }).status).toBe(412);
			expect(req("DELETE", path, "", { "if-match": etag3 }).status).toBe(204);
		});
	});

	it("forwards the If header from the Worker", async () => {
		const BASIC = `Basic ${btoa("alex:test-token")}`;
		const path = "/dav/addressbooks/alex/default/if-route.vcf";
		const call = (method: string, body: string, headers: Record<string, string> = {}) =>
			exports.default.fetch(
				new Request(`https://mail.test${path}`, {
					method,
					headers: { authorization: BASIC, "content-type": "text/vcard", ...headers },
					...(body ? { body } : {}),
				}),
			);
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:if-route", "FN:A", "END:VCARD", ""].join(
			"\r\n",
		);
		expect((await call("PUT", card)).status).toBe(201);
		expect((await call("PUT", card, { if: '(["0-0"])' })).status).toBe(412);
		expect((await call("DELETE", "", { if: '(["0-0"])' })).status).toBe(412);
		expect((await call("DELETE", "")).status).toBe(204);
	});
});

describe("round 8: ETags carry the store epoch (finding 2)", () => {
	it("stops an ETag from matching after a restore changes the epoch", async () => {
		await withDav("r8-etag", ({ req, put, sql }) => {
			const path = `${CAL}e-1.ics`;
			put(path, simple("e-1"));
			const epoch = sql
				.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'")
				.one().value;
			const old = req("GET", path).headers.etag as string;
			expect(old).toMatch(new RegExp(`^"${epoch}-\\d+"$`));
			sql.exec("UPDATE meta SET value = 'restored' WHERE key = 'epoch'");
		});
		await withDav("r8-etag", ({ req, put }) => {
			const path = `${CAL}e-1.ics`;
			const now = req("GET", path).headers.etag as string;
			expect(now).toMatch(/^"restored-\d+"$/);
			const stale = now.replace("restored", "old");
			expect(put(path, simple("e-1", "x"), { "if-match": stale }).status).toBe(412);
		});
	});
});

describe("round 8: sync tokens name their collection (finding 3)", () => {
	const SYNC = (token: string) =>
		`<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
	const tokenOf = (r: DavResponse) =>
		/<d:sync-token>([^<]+)<\/d:sync-token>/.exec(r.body)?.[1] ?? "";
	const MK = `<d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop></d:set></d:mkcol>`;

	it("refuses a token from a deleted and recreated collection, another one, or the future", async () => {
		await withDav("r8-sync", ({ req, put }) => {
			const col = "/dav/calendars/alex/work/";
			expect(req("MKCOL", col, MK).status).toBe(201);
			put(`${col}a.ics`, simple("a"));
			const first = req("REPORT", col, SYNC(""));
			const token = tokenOf(first);
			expect(token).toMatch(/^https:\/\/alexmiller\.net\/ns\/sync\/k[0-9a-z]+\/[0-9a-z]+-\d+$/);
			expect(req("REPORT", col, SYNC(token)).status).toBe(207);
			// Another collection's token.
			expect(req("REPORT", CAL, SYNC(token)).status).toBe(403);
			// A seq this collection never reached.
			expect(req("REPORT", col, SYNC(token.replace(/-\d+$/, "-999999"))).status).toBe(403);
			// Deleted and recreated at the same URL: the old token would miss the deletion.
			expect(req("DELETE", col).status).toBe(204);
			expect(req("MKCOL", col, MK).status).toBe(201);
			const again = req("REPORT", col, SYNC(token));
			expect(again.status).toBe(403);
			expect(again.body).toContain("valid-sync-token");
		});
	});

	it("keeps a quiet collection's token valid across compaction", async () => {
		await withDav("r8-compact", ({ req, put, sql }) => {
			put(`${CAL}q.ics`, simple("q"));
			const old = tokenOf(req("REPORT", CAL, SYNC("")));
			put("/dav/calendars/alex/default/other-change.ics", simple("other"));
			req("DELETE", `${CAL}other-change.ics`);
			const top = sql.exec<{ s: number }>("SELECT MAX(seq) AS s FROM changes").one().s;
			sql.exec(
				"INSERT INTO meta (key, value) VALUES ('compacted_seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				String(top + 5),
			);
			// dav_object and dav_gone keep every seq, so a token below the floor still syncs.
			const below = req("REPORT", CAL, SYNC(old));
			expect(below.status).toBe(207);
			expect(below.body).toContain("other-change.ics");
			const fresh = tokenOf(req("REPORT", CAL, SYNC("")));
			expect(fresh.endsWith(`-${top + 5}`)).toBe(true);
			// The token it got back is accepted, not refused forever.
			expect(req("REPORT", CAL, SYNC(fresh)).status).toBe(207);
		});
	});
});

describe("round 8: incoming invitations find a calendar and a free name (findings 4, 5, 10)", () => {
	it("falls back to the first calendar for the component when default is gone", async () => {
		await withDav("r8-default", ({ req, server, sql }) => {
			const mk = (slug: string, comps: string) =>
				req(
					"MKCOL",
					`/dav/calendars/alex/${slug}/`,
					`<d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set>${comps}</c:supported-calendar-component-set></d:prop></d:set></d:mkcol>`,
				);
			expect(mk("a-tasks", '<c:comp name="VTODO"/>').status).toBe(201);
			expect(mk("b-events", '<c:comp name="VEVENT"/>').status).toBe(201);
			expect(req("DELETE", CAL).status).toBe(204);
			const r = server.applyItip(invite("fb-1"), ORG, null);
			expect(r).toMatchObject({ action: "create", detail: "created in b-events" });
			expect(req("GET", "/dav/calendars/alex/b-events/fb-1.ics").status).toBe(200);
			const inbox = req(
				"PROPFIND",
				"/dav/calendars/alex/inbox/",
				'<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:schedule-default-calendar-URL/></d:prop></d:propfind>',
				{ depth: "0" },
			);
			expect(inbox.body).toContain("/dav/calendars/alex/b-events/");
			// Applied by the server: no actor on the change.
			const actors = sql
				.exec<{ actor: string | null }>(
					"SELECT actor FROM changes WHERE type = 'CalendarEvent' ORDER BY seq DESC LIMIT 1",
				)
				.toArray();
			expect(actors).toEqual([{ actor: null }]);
		});
	});

	it("gives an invitation a new name when its UID's name is taken", async () => {
		await withDav("r8-clash", ({ put, server, sql }) => {
			expect(put(`${CAL}clash-1.ics`, simple("someone-else")).status).toBe(201);
			expect(server.applyItip(invite("clash-1"), ORG, null).action).toBe("create");
			const rows = sql
				.exec<{ name: string; uid: string }>("SELECT name, uid FROM dav_object ORDER BY uid")
				.toArray();
			expect(rows).toHaveLength(2);
			expect(rows.find((r) => r.uid === "clash-1")?.name).not.toBe("clash-1.ics");
		});
	});

	it("records the method of a folded METHOD line", async () => {
		await withDav("r8-method", ({ server, sql }) => {
			const ics = invite("fold-1").replace("METHOD:REQUEST", "METHOD:REQ\r\n UEST");
			expect(server.applyItip(ics, ORG, null).action).toBe("create");
			const row = sql
				.exec<{ method: string }>("SELECT method FROM itip_message WHERE direction = 'in'")
				.one();
			expect(row.method).toBe("REQUEST");
		});
	});
});

describe("round 8: scheduling (finding 6)", () => {
	const series = (extra: string[] = [], seq = 0, tz: string[] = []) =>
		vevent(
			[
				"UID:s-1",
				"DTSTAMP:20261201T000000Z",
				"DTSTART:20270301T100000Z",
				"DTEND:20270301T110000Z",
				"RRULE:FREQ=DAILY;COUNT=5",
				"SUMMARY:Daily",
				`SEQUENCE:${seq}`,
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
				"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bo@example.org",
				...extra,
			],
			undefined,
			tz,
		);
	const comp = (lines: string[]) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
	const msg = (method: string, comps: string[][], tz: string[] = []) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			`METHOD:${method}`,
			...tz,
			...comps.flat(),
			"END:VCALENDAR",
			"",
		].join("\r\n");
	const ours = (s: string) => s.replace(`ORGANIZER:mailto:${ORG}`, `ORGANIZER:mailto:${ME}`);

	it("(a) keeps no override for an occurrence whose reply fails a check", () => {
		const stored = ours(series([], 2));
		const reply = msg("REPLY", [
			comp([
				"UID:s-1",
				"DTSTAMP:20261202T000000Z",
				"SEQUENCE:2",
				`ORGANIZER:mailto:${ME}`,
				"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bo@example.org",
			]),
			comp([
				"UID:s-1",
				"DTSTAMP:20261202T000000Z",
				"RECURRENCE-ID:20270302T100000Z",
				"SEQUENCE:1",
				`ORGANIZER:mailto:${ME}`,
				"ATTENDEE;PARTSTAT=DECLINED:mailto:bo@example.org",
			]),
		]);
		const r = applyIncoming(reply, "bo@example.org", MINE, stored);
		expect(r.action).toBe("update");
		expect((r as { data: string }).data).not.toContain("RECURRENCE-ID");
	});

	it("(a) matches a zoned RECURRENCE-ID in a reply by its instant", () => {
		const stored = ours(series());
		// 11:00 at +01:00 is the 10:00Z occurrence.
		const reply = msg(
			"REPLY",
			[
				comp([
					"UID:s-1",
					"DTSTAMP:20261202T000000Z",
					"RECURRENCE-ID;TZID=Europe/Berlin:20270302T110000",
					"SEQUENCE:0",
					`ORGANIZER:mailto:${ME}`,
					"ATTENDEE;PARTSTAT=DECLINED:mailto:bo@example.org",
				]),
			],
			PLUS1,
		);
		const r = applyIncoming(reply, "bo@example.org", MINE, stored);
		expect(r.action).toBe("update");
		const data = (r as { data: string }).data;
		// The override is found again by its instant, and only one is made.
		expect(data.match(/RECURRENCE-ID/g)).toHaveLength(1);
		const again = applyIncoming(
			reply.replace("DTSTAMP:20261202T000000Z", "DTSTAMP:20261203T000000Z"),
			"bo@example.org",
			MINE,
			data,
		);
		expect((again as { data: string }).data.match(/RECURRENCE-ID/g)).toHaveLength(1);
	});

	it("(b) writes an occurrence CANCEL as one UTC EXDATE", () => {
		const cancel = (stamp: string) =>
			msg(
				"CANCEL",
				[
					comp([
						"UID:s-1",
						`DTSTAMP:${stamp}`,
						"RECURRENCE-ID;TZID=Europe/Berlin:20270303T110000",
						"SEQUENCE:0",
						`ORGANIZER:mailto:${ORG}`,
						`ATTENDEE:mailto:${ME}`,
						"STATUS:CANCELLED",
					]),
				],
				PLUS1,
			);
		const r1 = applyIncoming(cancel("20261202T000000Z"), ORG, MINE, series());
		const d1 = (r1 as { data: string }).data;
		expect(d1).toContain("EXDATE:20270303T100000Z");
		expect(d1).not.toContain("EXDATE;TZID");
		const r2 = applyIncoming(cancel("20261203T000000Z"), ORG, MINE, d1);
		expect((r2 as { data: string }).data.match(/EXDATE/g)).toHaveLength(1);
	});

	it("(c) applies a remembered occurrence CANCEL when the series first arrives", () => {
		const history = {
			cancels: new Map([["20270303T100000Z", { seq: 0, dtstamp: "20261202T000000Z" }]]),
			replies: new Map(),
		};
		const req = series().replace("VERSION:2.0", "VERSION:2.0\r\nMETHOD:REQUEST");
		const r = applyIncoming(req, ORG, MINE, null, history);
		expect(r.action).toBe("create");
		expect((r as { data: string }).data).toContain("EXDATE:20270303T100000Z");
	});

	it("(d) sends no CANCEL when only SCHEDULE-AGENT changes", () => {
		const mine = ours(simple("sa-1")).replace(
			"SUMMARY:Plan",
			`SUMMARY:Plan\r\nORGANIZER:mailto:${ME}\r\nATTENDEE:mailto:bo@example.org`,
		);
		const next = mine.replace(
			"ATTENDEE:mailto:bo@example.org",
			"ATTENDEE;SCHEDULE-AGENT=CLIENT:mailto:bo@example.org",
		);
		const out = schedulePut(mine, next, MINE, Date.UTC(2026, 11, 5));
		expect(out.messages.filter((m) => m.method === "CANCEL")).toEqual([]);
	});

	it("(e) refuses ADD", () => {
		const add = series().replace("VERSION:2.0", "VERSION:2.0\r\nMETHOD:ADD");
		expect(applyIncoming(add, ORG, MINE, series())).toEqual({
			action: "ignore",
			detail: "method ADD not handled",
		});
	});

	it("(f) leaves an override newer than a whole-event CANCEL alone", () => {
		const stored = series([], 0).replace(
			"END:VEVENT\r\nEND:VCALENDAR",
			[
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:s-1",
				"DTSTAMP:20261210T000000Z",
				"RECURRENCE-ID:20270302T100000Z",
				"DTSTART:20270302T120000Z",
				"DTEND:20270302T130000Z",
				"SEQUENCE:0",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE:mailto:${ME}`,
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n"),
		);
		const cancel = msg("CANCEL", [
			comp([
				"UID:s-1",
				"DTSTAMP:20261205T000000Z",
				"SEQUENCE:0",
				`ORGANIZER:mailto:${ORG}`,
				`ATTENDEE:mailto:${ME}`,
				"STATUS:CANCELLED",
			]),
		]);
		const r = applyIncoming(cancel, ORG, MINE, stored);
		const data = (r as { data: string }).data;
		expect(data).toContain("DTSTAMP:20261210T000000Z");
		// Round 9: the override was revised after the CANCEL, so it stands (per-component revision).
		expect(data.match(/STATUS:CANCELLED/g)).toHaveLength(1);
	});

	it("(g) ignores a message with too many components", () => {
		const one = comp([
			"UID:s-1",
			"DTSTAMP:20261202T000000Z",
			`ORGANIZER:mailto:${ORG}`,
			`ATTENDEE:mailto:${ME}`,
		]);
		const big = msg(
			"REQUEST",
			Array.from({ length: 201 }, (_, i) => [
				...one.slice(0, -1),
				`RECURRENCE-ID:2027${String(1 + Math.floor(i / 28)).padStart(2, "0")}${String(1 + (i % 28)).padStart(2, "0")}T100000Z`,
				"END:VEVENT",
			]),
		);
		expect(applyIncoming(big, ORG, MINE, null)).toEqual({
			action: "ignore",
			detail: "more than 200 components",
		});
	});
});

describe("round 8: recurrence and time ranges (findings 7, 8)", () => {
	it("doesn't count a VTIMEZONE rule as a recurring event", () => {
		const tz = [
			"BEGIN:VTIMEZONE",
			"TZID:X",
			"BEGIN:STANDARD",
			"DTSTART:19701101T020000",
			"RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
			"TZOFFSETFROM:-0600",
			"TZOFFSETTO:-0700",
			"END:STANDARD",
			"END:VTIMEZONE",
		];
		const one = vevent(
			["UID:t", "DTSTAMP:20261201T000000Z", "DTSTART;TZID=X:20270301T100000"],
			undefined,
			tz,
		);
		expect(recurs(one)).toBe(false);
		expect(recurs(one.replace("DTSTART;TZID", "RRULE:FREQ=DAILY\r\nDTSTART;TZID"))).toBe(true);
	});

	it("matches a zero-length event that starts at the range start", async () => {
		await withDav("r8-zero", ({ req, put }) => {
			const at = vevent([
				"UID:z-1",
				"DTSTAMP:20261201T000000Z",
				"DTSTART:20270301T100000Z",
				"DTEND:20270301T100000Z",
			]);
			expect(put(`${CAL}z-1.ics`, at).status).toBe(201);
			const query = (start: string) =>
				req(
					"REPORT",
					CAL,
					`<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${start}" end="20270301T110000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
				).body;
			expect(query("20270301T100000Z")).toContain("z-1.ics");
			expect(query("20270301T100001Z")).not.toContain("z-1.ics");
		});
	});
});

describe("round 8: XML and CardDAV (finding 9)", () => {
	it("writes an unnamespaced property without an empty prefix declaration", () => {
		expect(tag("{}foo", null)).toBe("<foo/>");
		expect(tag("{urn:x}foo", "a")).toBe('<x:foo xmlns:x="urn:x">a</x:foo>');
	});

	it("scopes namespace declarations to their element", () => {
		const el = parseXml('<a xmlns="urn:a"><b xmlns:p="urn:p"><p:c/></b><d/></a>');
		expect(el.children[0]?.children[0]).toMatchObject({ ns: "urn:p", name: "c" });
		expect(el.children[1]).toMatchObject({ ns: "urn:a", name: "d" });
		expect(() => parseXml('<a><b xmlns:p="urn:p"/><p:c/></a>')).toThrow();
		expect(() => parseXml("<__proto__:a/>")).toThrow();
	});

	it("refuses two vCards in one resource", () => {
		const one = ["BEGIN:VCARD", "VERSION:3.0", "UID:a", "FN:A", "END:VCARD"];
		expect(readVCard([...one, ""].join("\r\n"))).toEqual({ uid: "a", fn: "A" });
		expect(readVCard([...one, ...one, ""].join("\r\n"))).toBe("exactly one vCard per resource");
	});

	it("matches a prop-filter against one property instance at a time", () => {
		const card = [
			"BEGIN:VCARD",
			"VERSION:3.0",
			"UID:p",
			"FN:P",
			"TEL;TYPE=work:111",
			'TEL;TYPE="home;x":222',
			"END:VCARD",
			"",
		].join("\r\n");
		const filter = (inner: string) =>
			cardFilter(
				parseXml(
					`<c:filter xmlns:c="urn:ietf:params:xml:ns:carddav"><c:prop-filter name="TEL" test="allof">${inner}</c:prop-filter></c:filter>`,
				),
			);
		const work = '<c:param-filter name="TYPE"><c:text-match>work</c:text-match></c:param-filter>';
		expect(filter(`<c:text-match>222</c:text-match>${work}`)(card)).toBe(false);
		expect(filter(`<c:text-match>111</c:text-match>${work}`)(card)).toBe(true);
		// A quoted parameter value keeps its semicolon.
		expect(
			filter(
				'<c:param-filter name="TYPE"><c:text-match match-type="equals">home;x</c:text-match></c:param-filter>',
			)(card),
		).toBe(true);
		// An unsupported match type is refused even when no card has the property.
		expect(() => filter('<c:text-match match-type="regex">x</c:text-match>')).toThrow();
	});
});

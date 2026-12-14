import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseXml, XmlError } from "../src/dav/xml";

const BASIC = `Basic ${btoa("alex:test-token")}`;
const HOME = "/dav/addressbooks/alex/";
const BOOK = `${HOME}default/`;

async function dav(
	method: string,
	path: string,
	body = "",
	headers: Record<string, string> = {},
): Promise<Response> {
	return exports.default.fetch(
		new Request(`https://mail.test${path}`, {
			method,
			headers: {
				authorization: BASIC,
				"content-type": method === "PUT" ? "text/vcard" : "application/xml",
				...headers,
			},
			...(body ? { body } : {}),
		}),
	);
}

const card = (uid: string, fn: string) =>
	["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${fn}`, "N:;;;;", "END:VCARD", ""].join("\r\n");

const SYNC = (token: string) =>
	`<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;

function syncToken(xml: string): string {
	return /<d:sync-token>([^<]+)<\/d:sync-token>\s*<\/d:multistatus>/.exec(xml)?.[1] ?? "";
}

describe("xml reader", () => {
	it("resolves namespaces and refuses DTDs", () => {
		const el = parseXml(
			'<?xml version="1.0"?><A:propfind xmlns:A="DAV:"><A:prop><C:getctag xmlns:C="http://calendarserver.org/ns/"/><displayname xmlns="DAV:">a &amp; b</displayname></A:prop></A:propfind>',
		);
		expect(el).toMatchObject({ ns: "DAV:", name: "propfind" });
		const prop = el.children[0];
		expect(prop?.children.map((c) => `${c.ns}|${c.name}`)).toEqual([
			"http://calendarserver.org/ns/|getctag",
			"DAV:|displayname",
		]);
		expect(prop?.children[1]?.text).toBe("a & b");
		expect(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><x/>')).toThrow(XmlError);
		expect(() => parseXml("<a><b></a>")).toThrow(XmlError);
	});
});

describe("CardDAV", () => {
	it("discovers, stores, syncs and deletes contacts", async () => {
		expect((await exports.default.fetch(new Request("https://mail.test/dav/"))).status).toBe(401);
		const wk = await exports.default.fetch(
			new Request("https://mail.test/.well-known/carddav", { redirect: "manual" }),
		);
		expect(wk.status).toBe(308);
		expect(wk.headers.get("location")).toBe("/dav/");

		const principal = await dav(
			"PROPFIND",
			"/dav/",
			'<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>',
			{ depth: "0" },
		);
		expect(principal.status).toBe(207);
		expect(await principal.text()).toContain("<d:href>/dav/principals/alex/</d:href>");
		const homeSet = await (
			await dav(
				"PROPFIND",
				"/dav/principals/alex/",
				'<d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:addressbook-home-set/></d:prop></d:propfind>',
				{ depth: "0" },
			)
		).text();
		expect(homeSet).toContain(`<card:addressbook-home-set><d:href>${HOME}</d:href>`);
		const books = await (await dav("PROPFIND", HOME, "", { depth: "1" })).text();
		expect(books).toContain(`<d:href>${BOOK}</d:href>`);
		expect(books).toContain("<card:addressbook/>");

		const initial = await dav("REPORT", BOOK, SYNC(""));
		const t0 = syncToken(await initial.text());
		expect(t0).toMatch(/^https:\/\/alexmiller\.net\/ns\/sync\//);

		const put = await dav("PUT", `${BOOK}ann.vcf`, card("ann-1", "Ann"), {
			"content-type": "text/vcard",
			"if-none-match": "*",
		});
		expect(put.status).toBe(201);
		const etag = put.headers.get("etag") as string;
		expect(
			(await dav("PUT", `${BOOK}ann.vcf`, card("ann-1", "Ann"), { "if-none-match": "*" })).status,
		).toBe(412);
		const clash = await dav("PUT", `${BOOK}other.vcf`, card("ann-1", "Ann again"));
		expect(clash.status).toBe(403);
		expect(await clash.text()).toContain("no-uid-conflict");
		const bad = await dav("PUT", `${BOOK}bad.vcf`, "BEGIN:VCARD\r\nFN:x\r\nEND:VCARD\r\n");
		expect(await bad.text()).toContain("valid-address-data");
		expect((await dav("PUT", `${BOOK}bo.vcf`, card("bo-1", "Bo"))).status).toBe(201);

		const got = await dav("GET", `${BOOK}ann.vcf`);
		expect(got.headers.get("etag")).toBe(etag);
		expect(await got.text()).toContain("FN:Ann");

		const first = await (await dav("REPORT", BOOK, SYNC(t0))).text();
		expect(first).toContain(`${BOOK}ann.vcf`);
		expect(first).toContain(`${BOOK}bo.vcf`);
		const t1 = syncToken(first);

		expect(
			(await dav("PUT", `${BOOK}ann.vcf`, card("ann-1", "Ann Lee"), { "if-match": '"1"' })).status,
		).toBe(412);
		const updated = await dav("PUT", `${BOOK}ann.vcf`, card("ann-1", "Ann Lee"), {
			"if-match": etag,
		});
		expect(updated.status).toBe(204);
		expect((await dav("DELETE", `${BOOK}bo.vcf`)).status).toBe(204);

		const delta = await (await dav("REPORT", BOOK, SYNC(t1))).text();
		expect(delta).toContain(`<d:href>${BOOK}ann.vcf</d:href><d:propstat>`);
		expect(delta).toContain(
			`<d:href>${BOOK}bo.vcf</d:href><d:status>HTTP/1.1 404 Not Found</d:status>`,
		);
		expect((await dav("REPORT", BOOK, SYNC("https://alexmiller.net/ns/sync/old-1"))).status).toBe(
			403,
		);

		const multi = await (
			await dav(
				"REPORT",
				BOOK,
				`<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop><d:href>${BOOK}ann.vcf</d:href><d:href>${BOOK}bo.vcf</d:href></card:addressbook-multiget>`,
			)
		).text();
		expect(multi).toContain("FN:Ann Lee");
		expect(multi).toContain(`<d:href>${BOOK}bo.vcf</d:href><d:status>HTTP/1.1 404 Not Found`);

		const mk = await dav(
			"MKCOL",
			`${HOME}work/`,
			'<d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Work</d:displayname></d:prop></d:set></d:mkcol>',
		);
		expect(mk.status).toBe(201);
		const patch = await dav(
			"PROPPATCH",
			`${HOME}work/`,
			'<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop><d:displayname>Office</d:displayname></d:prop></d:set></d:propertyupdate>',
		);
		expect(patch.status).toBe(207);
		const after = await (await dav("PROPFIND", `${HOME}work/`, "", { depth: "0" })).text();
		expect(after).toContain("<d:displayname>Office</d:displayname>");
		expect((await dav("DELETE", `${HOME}work/`)).status).toBe(204);
		expect((await dav("PROPFIND", `${HOME}work/`, "", { depth: "0" })).status).toBe(404);
	});
});

const CAL_HOME = "/dav/calendars/alex/";
const ical = (lines: string[]) =>
	["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...lines, "END:VCALENDAR", ""].join(
		"\r\n",
	);
const event = (uid: string, start: string, end: string, extra: string[] = []) =>
	ical([
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`DTSTAMP:20261201T000000Z`,
		`DTSTART${start}`,
		`DTEND${end}`,
		"SUMMARY:x",
		...extra,
		"END:VEVENT",
	]);
const putCal = (path: string, body: string, headers: Record<string, string> = {}) =>
	dav("PUT", path, body, { "content-type": "text/calendar", ...headers });
const query = (range: string) =>
	`<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">${range}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

describe("CalDAV", () => {
	it("discovers, stores, filters and syncs events", async () => {
		const wk = await exports.default.fetch(
			new Request("https://mail.test/.well-known/caldav", { redirect: "manual" }),
		);
		expect(wk.status).toBe(308);
		const principal = await (
			await dav(
				"PROPFIND",
				"/dav/principals/alex/",
				'<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>',
				{ depth: "0" },
			)
		).text();
		expect(principal).toContain(`<c:calendar-home-set><d:href>${CAL_HOME}</d:href>`);
		const home = await (await dav("PROPFIND", CAL_HOME, "", { depth: "1" })).text();
		expect(home).toContain(`<d:href>${CAL_HOME}default/</d:href>`);
		expect(home).toContain('<c:comp name="VEVENT"/><c:comp name="VTODO"/>');

		const mk = await dav(
			// workerd rejects the MKCALENDAR method, so clients use extended MKCOL (RFC 5689).
			"MKCOL",
			`${CAL_HOME}work/`,
			'<d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ical="http://apple.com/ns/ical/"><d:set><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname><ical:calendar-color>#FF0000FF</ical:calendar-color><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></d:mkcol>',
		);
		expect(mk.status).toBe(201);
		const W = `${CAL_HOME}work/`;

		const t0 = syncToken(await (await dav("REPORT", W, SYNC(""))).text());
		const one = await putCal(
			`${W}standup.ics`,
			event("su-1", ":20261210T150000Z", ":20261210T153000Z"),
			{ "if-none-match": "*" },
		);
		expect(one.status).toBe(201);
		expect(one.headers.get("etag")).toMatch(/^"[0-9a-z]+-\d+"$/);
		expect(
			(
				await putCal(
					`${W}weekly.ics`,
					event(
						"wk-1",
						";TZID=America/Denver:20261201T090000",
						";TZID=America/Denver:20261201T100000",
						["RRULE:FREQ=WEEKLY"],
					),
				)
			).status,
		).toBe(201);
		expect(
			await (
				await putCal(
					`${W}m.ics`,
					event("m-1", ":20261210T150000Z", ":20261210T160000Z").replace(
						"VERSION:2.0",
						"VERSION:2.0\r\nMETHOD:REQUEST",
					),
				)
			).text(),
		).toContain("valid-calendar-data");
		const todo = ical(["BEGIN:VTODO", "UID:t-1", "DTSTAMP:20261201T000000Z", "END:VTODO"]);
		expect(await (await putCal(`${W}t.ics`, todo)).text()).toContain(
			"supported-calendar-component",
		);
		expect((await putCal(`${CAL_HOME}default/t.ics`, todo)).status).toBe(201);

		const dec10 = await (
			await dav(
				"REPORT",
				W,
				query('<c:time-range start="20261210T000000Z" end="20261211T000000Z"/>'),
			)
		).text();
		expect(dec10).toContain(`${W}standup.ics`);
		// The series runs on Tuesdays; 10 December is a Thursday.
		expect(dec10).not.toContain(`${W}weekly.ics`);
		const nov = await (
			await dav(
				"REPORT",
				W,
				query('<c:time-range start="20261101T000000Z" end="20261102T000000Z"/>'),
			)
		).text();
		expect(nov).not.toContain("standup.ics");
		expect(nov).not.toContain("weekly.ics");
		const jan = await (
			await dav(
				"REPORT",
				W,
				query('<c:time-range start="20270105T000000Z" end="20270106T000000Z"/>'),
			)
		).text();
		expect(jan).not.toContain("standup.ics");
		expect(jan).toContain("weekly.ics");

		const multi = await (
			await dav(
				"REPORT",
				W,
				`<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>${W}standup.ics</d:href></c:calendar-multiget>`,
			)
		).text();
		expect(multi).toContain("UID:su-1");
		const expand = await (
			await dav(
				"REPORT",
				W,
				`<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data><c:expand start="20261201T000000Z" end="20261216T000000Z"/></c:calendar-data></d:prop><d:href>${W}weekly.ics</d:href></c:calendar-multiget>`,
			)
		).text();
		// 1, 8 and 15 December, 09:00 MST = 16:00Z, each with its RECURRENCE-ID and no RRULE.
		expect(expand.match(/BEGIN:VEVENT/g)?.length).toBe(3);
		expect(expand).toContain("RECURRENCE-ID:20261208T160000Z");
		expect(expand).toContain("DTSTART:20261215T160000Z");
		expect(expand).not.toContain("RRULE");

		const sync = await (await dav("REPORT", W, SYNC(t0))).text();
		expect(sync).toContain(`${W}standup.ics`);
		expect(sync).toContain(`${W}weekly.ics`);

		const patch = await dav(
			"PROPPATCH",
			W,
			'<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/"><d:set><d:prop><ical:calendar-color>#00FF00FF</ical:calendar-color></d:prop></d:set></d:propertyupdate>',
		);
		expect(await patch.text()).toContain("200 OK");
		const props = await (await dav("PROPFIND", W, "", { depth: "0" })).text();
		expect(props).toContain("<ical:calendar-color>#00FF00FF</ical:calendar-color>");

		// A JMAP device token works too: here the account token as Bearer.
		const bearer = await exports.default.fetch(
			new Request(`https://mail.test${W}standup.ics`, {
				headers: { authorization: "Bearer test-token" },
			}),
		);
		expect(bearer.status).toBe(200);
		expect(bearer.headers.get("content-type")).toContain("text/calendar");
	});
});

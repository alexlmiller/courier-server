// Regression tests for the security and scale review of December 2026. Each block names the
// finding (P1-1, P2-3 and so on).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { migrate } from "../src/account/migrations";
import { builderFromSnapshot, MAX_DEFERRALS, runSend, runSentCopy } from "../src/account/outbound";
import { authenticatedFrom, spamVerdict, trustedAuthResults } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	checkpointPrefix,
	loadCheckpoint,
	type Manifest,
	tableDigest,
	wipe,
	writeCheckpoint,
} from "../src/backup/checkpoint";
import { applyJournal, journalKey, listJournal } from "../src/backup/journal";
import { DavHandler } from "../src/dav/handler";
import { parseCal, writeProp } from "../src/dav/ical";
import { applyIncoming, type History, MAX_ATTENDEES, messageRevision } from "../src/dav/scheduling";
import { readICal } from "../src/dav/vcard";
import { escapeXml, key, parseXml, tag, XmlError } from "../src/dav/xml";
import { issueRequest, parseFeedback } from "../src/feedback";
import { acceptMessage } from "../src/ingest/accept";
import { contentHash } from "../src/ingest/dedupe";
import { changesFor } from "../src/jmap/changes";
import { destroyEmailRow, insertEmail } from "../src/jmap/mail";
import { MailcoreError, parseEmail, partBytes } from "../src/mailcore";
import { sha256Hex } from "../src/util/ids";
import { accessHeaders } from "./helpers";

type Args = Record<string, unknown>;
type Responses = [string, Args, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/settings",
];

async function jmap(object: string, methodCalls: unknown[]): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, { kind: "owner" });
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function raw(lines: string[]): Uint8Array {
	return new TextEncoder().encode(`${lines.join("\r\n")}\r\n`);
}

/** Delivers a message to `object` without the queue and returns its Email id. */
async function deliver(object: string, lines: string[], authResults: string | null = null) {
	const bytes = raw(lines);
	const rec = await acceptMessage(env, bytes, {
		mailFrom: "ann@example.com",
		rcptTo: "alex@household.test",
		source: "test",
		authResults,
		forwardTo: null,
	});
	const r = await namedStub(env, object).ingest(rec.receiptId, parseEmail(bytes));
	return r.emailId as string;
}

const PLAIN = (id: string, subject = "hi") => [
	"From: Ann <ann@example.com>",
	"To: alex@household.test",
	`Subject: ${subject}`,
	`Message-ID: <${id}@example.com>`,
	"Date: Sat, 05 Dec 2026 10:00:00 +0000",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"body",
];

describe("P1-1: no prototype keys in patches or lookups", () => {
	it("refuses __proto__ paths and doesn't pollute Object.prototype", async () => {
		const id = await deliver("alex", PLAIN("p1"));
		const r = await jmap("alex", [
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[id]: { "keywords/__proto__/x": "SELECT 1" },
					},
				},
				"s",
			],
			["Email/set", { accountId: "alex", update: { [id]: { "keywords/a/b": true } } }, "deep"],
			[
				"Email/set",
				{ accountId: "alex", update: { [id]: { "mailboxIds/constructor": true } } },
				"ctor",
			],
		]);
		expect(((r[0]?.[1].notUpdated ?? {}) as Args)[id]).toMatchObject({ type: "invalidPatch" });
		expect(((r[1]?.[1].notUpdated ?? {}) as Args)[id]).toMatchObject({ type: "invalidPatch" });
		expect(((r[2]?.[1].notUpdated ?? {}) as Args)[id]).toMatchObject({ type: "invalidPatch" });
		expect(({} as Args).x).toBeUndefined();
	});

	it("rejects sort properties inherited from Object.prototype", async () => {
		for (const property of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
			const r = await jmap("alex", [
				["Email/query", { accountId: "alex", sort: [{ property }] }, "q"],
			]);
			expect(r[0]?.[0]).toBe("error");
			expect(r[0]?.[1].type).toBe("unsupportedSort");
		}
	});

	it("rejects methods inherited from Object.prototype", async () => {
		const r = await jmap("alex", [["constructor", { accountId: "alex" }, "c"]]);
		expect(r[0]?.[1].type).toBe("unknownMethod");
	});
});

describe("P1-2: Authentication-Results is tokenized and From must align", () => {
	const ar = (value: string, extra: [string, string][] = []) => ({
		headers: [["Authentication-Results", value] as [string, string], ...extra],
	});
	it("doesn't read results inside quoted strings or comments", () => {
		const quoted = ar(
			'mx.cloudflare.net; spf=pass smtp.mailfrom="a; dmarc=pass"@evil.example; dmarc=fail header.from=evil.example policy.dmarc=reject',
		);
		expect(trustedAuthResults(quoted)).toMatchObject({ dmarc: "fail", dmarcPolicy: "reject" });
		expect(spamVerdict(quoted).junk).toBe(true);
		const comment = ar(
			"mx.cloudflare.net; dkim=none (comment; dmarc=pass); dmarc=fail (p=reject sp=reject) header.from=evil.example",
		);
		expect(trustedAuthResults(comment)).toMatchObject({ dmarc: "fail", dmarcPolicy: "reject" });
		const nested = ar("mx.cloudflare.net; spf=pass (a (b; dmarc=pass) c); dmarc=none");
		expect(trustedAuthResults(nested)?.dmarc).toBe("none");
		const published = ar(
			"mx.cloudflare.net; dmarc=fail policy.published-domain-policy=quarantine header.from=x.example",
		);
		expect(trustedAuthResults(published)?.dmarcPolicy).toBe("quarantine");
	});

	it("requires one From field with one address in the DMARC domain", () => {
		const from = (addrs: string[], fields = 1, domain = "org.example") => ({
			headers: [
				["Authentication-Results", `mx.cloudflare.net; dmarc=pass header.from=${domain}`] as [
					string,
					string,
				],
				...Array.from({ length: fields }, () => ["From", addrs.join(", ")] as [string, string]),
			],
			from: addrs.map((email) => ({ name: null, email })),
			fromCount: fields,
			headersTruncated: false,
		});
		expect(authenticatedFrom(from(["boss@org.example"]))).toEqual({ address: "boss@org.example" });
		expect(authenticatedFrom(from(["boss@org.example"], 2))).toHaveProperty("error");
		expect(authenticatedFrom(from(["evil@x.example", "boss@org.example"]))).toHaveProperty("error");
		expect(authenticatedFrom(from(["boss@other.example"]))).toHaveProperty("error");
		const missing = from(["boss@org.example"]);
		missing.headers[0] = ["Authentication-Results", "mx.cloudflare.net; dmarc=pass"];
		expect(authenticatedFrom(missing)).toHaveProperty("error");
	});
});

describe("P1-5: mailcore results carry an explicit status", () => {
	it("returns a part whose first byte is '!' and still reports real errors", () => {
		const bytes = raw([
			"From: ann@example.com",
			"To: alex@household.test",
			"Subject: bang",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"see attached",
			"--b",
			'Content-Type: text/plain; name="note.txt"',
			'Content-Disposition: attachment; filename="note.txt"',
			"",
			"!IMPORTANT this attachment starts with 0x21",
			"--b--",
		]);
		const parsed = parseEmail(bytes);
		const id = parsed.attachments[0] as number;
		expect(new TextDecoder().decode(partBytes(bytes, id))).toMatch(/^!IMPORTANT/);
		expect(() => partBytes(bytes, 999)).toThrow(MailcoreError);
	});
});

describe("P1-6 and P2-6: DAV XML names, references and scanning", () => {
	it("refuses element names that aren't XML names", () => {
		const evil =
			'<d:propfind xmlns:d="DAV:" xmlns:p="DAV:}/>&lt;d:injected&gt;pwn&lt;/d:injected&gt;&lt;d:z"><d:prop><p:x/></d:prop></d:propfind>';
		// The namespace URI is just a string; the name stays a name, so the output has no new element.
		const root = parseXml(evil);
		const prop = root.children[0]?.children[0];
		const out = tag(key(prop?.ns ?? "", prop?.name ?? ""), null);
		expect(out).not.toContain("<d:injected>");
		expect(out).toMatch(/^<x:x xmlns:x="[^"]*"\/>$/);
		expect(() => parseXml('<d:a xmlns:d="DAV:"><d:b}c/></d:a>')).toThrow(XmlError);
		expect(() => tag("{DAV:}a/><d:injected", null)).toThrow(XmlError);
	});

	it("rejects character references XML can't carry instead of crashing", () => {
		for (const ref of ["&#99999999;", "&#0;", "&#xD800;", "&#x1;"])
			expect(() => parseXml(`<a>${ref}</a>`)).toThrow(XmlError);
		expect(parseXml("<a>&#x263A;</a>").text).toBe("☺");
	});

	it("scans long attribute lists in linear time", () => {
		const attrs = Array.from({ length: 4000 }, (_, i) => `a${i}="v"`).join(" ");
		const start = Date.now();
		parseXml(`<a ${attrs}/>`);
		expect(Date.now() - start).toBeLessThan(250);
	});

	it("drops characters XML 1.0 can't carry from responses", () => {
		expect(escapeXml("a\u0001b\u0008c\td￿e\uD800f")).toBe("abc\tdef");
	});
});

describe("P1-4: one outside invitation can't break calendar queries", () => {
	const invite = (rule: string) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:fast-1",
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20261201T000000Z",
			"DURATION:PT1S",
			`RRULE:${rule}`,
			"SEQUENCE:0",
			"ORGANIZER:mailto:org@example.org",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
	it("refuses SECONDLY and MINUTELY rules by mail", () => {
		const me = new Set(["alex@household.test"]);
		for (const rule of ["FREQ=SECONDLY", "FREQ=MINUTELY;INTERVAL=5"])
			expect(applyIncoming(invite(rule), "org@example.org", me, null)).toMatchObject({
				action: "ignore",
			});
		expect(applyIncoming(invite("FREQ=DAILY"), "org@example.org", me, null).action).toBe("create");
	});

	it("returns other events when one is past the instance limit", async () => {
		await runInDurableObject(namedStub(env, "sec-cal"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store.as("owner"), "alex", ["alex@household.test"]);
			const put = (name: string, body: string) =>
				h.handle({
					method: "PUT",
					path: `/dav/calendars/alex/default/${name}`,
					headers: { "content-type": "text/calendar" },
					body,
				});
			expect(
				put("fast.ics", invite("FREQ=SECONDLY").replace("METHOD:REQUEST\r\n", "")).status,
			).toBe(201);
			const normal = invite("FREQ=DAILY;COUNT=400")
				.replace("METHOD:REQUEST\r\n", "")
				.replace("UID:fast-1", "UID:daily-1");
			expect(put("daily.ics", normal).status).toBe(201);
			const events = h.events(Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 2));
			expect(events.find((e) => e.name === "daily.ics")?.ics).toContain("RECURRENCE-ID");
			expect(events.find((e) => e.name === "fast.ics")).toMatchObject({ incomplete: true });
		});
	});
});

describe("P2-4: outbound kill switch, deferral cap, state guard, Bcc-only, Sent copy", () => {
	const ENVELOPE = {
		mailFrom: { email: "alex@household.test", parameters: null },
		rcptTo: [{ email: "bob@example.com", parameters: null }],
	};
	const mime = (to: string | null) =>
		raw([
			"From: Alex <alex@household.test>",
			...(to ? [`To: ${to}`] : []),
			"Subject: out",
			"Message-ID: <out-1@household.test>",
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"hello",
		]);
	/** A queued outbox row for a stored snapshot, in a fresh object. */
	const setup = async (name: string, fn: (store: Store, blobId: string) => Promise<void>) => {
		const bytes = mime("bob@example.com");
		const blobId = await writeBlob(env.BLOBS, bytes);
		await runInDurableObject(namedStub(env, name), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.run(
				`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
				VALUES ('s1', 'e1', 'i1', ?, ?, 't1', 0, 'queued', 0)`,
				blobId,
				JSON.stringify(ENVELOPE),
			);
			await fn(store, blobId);
		});
	};
	const outboxState = (store: Store) =>
		store.one<{ state: string; error: string | null }>(
			"SELECT state, error FROM outbox WHERE id = 's1'",
		);

	it("holds a queued send when SEND_ENABLED is off at release time", async () => {
		await setup("p24-off", async (store) => {
			let calls = 0;
			const email = {
				send: async () => {
					calls++;
					return { messageId: "x" };
				},
			} as unknown as SendEmail;
			expect(await runSend({ store, bucket: env.BLOBS, email, sendEnabled: false }, "s1")).toBe(
				true,
			);
			expect(calls).toBe(0);
			expect(outboxState(store)?.state).toBe("held");
		});
	});

	it("fails after the last daily-limit deferral instead of retrying forever", async () => {
		await setup("p24-daily", async (store) => {
			const email = {
				send: async () => {
					throw new Error("daily sending quota exceeded");
				},
			} as unknown as SendEmail;
			const deps = { store, bucket: env.BLOBS, email, sendEnabled: true };
			for (let i = 1; i < MAX_DEFERRALS; i++) {
				expect(await runSend(deps, "s1")).toBeTypeOf("number");
				expect(outboxState(store)?.state).toBe("queued");
			}
			expect(await runSend(deps, "s1")).toBe(true);
			expect(outboxState(store)).toMatchObject({ state: "failed" });
		});
	});

	it("doesn't overwrite a state another path set during the call", async () => {
		await setup("p24-guard", async (store) => {
			const email = {
				send: async () => {
					store.run("UPDATE outbox SET state = 'canceled' WHERE id = 's1'");
					return { messageId: "<late@cf>" };
				},
			} as unknown as SendEmail;
			await runSend({ store, bucket: env.BLOBS, email, sendEnabled: true }, "s1");
			expect(outboxState(store)?.state).toBe("canceled");
			const attempt = store.one<{ result: string }>("SELECT result FROM send_attempt");
			expect(attempt?.result).toBe("accepted");
		});
	});

	it("replaces the client's unchanged copy, draft or already filed, so Sent holds one", async () => {
		for (const draft of [true, false]) {
			await setup(`p24-copy-${draft}`, async (store, blobId) => {
				const bytes = mime("bob@example.com");
				const id = insertEmail(store, {
					blobId,
					receiptId: null,
					parsed: parseEmail(bytes),
					receivedAt: Date.now(),
					mailboxIds: [],
					keywords: draft ? ["$draft"] : ["$seen", "$flagged"],
				});
				store.run(
					"UPDATE outbox SET email_id = ?, state = 'accepted', cf_message_id = '<cf-1@x>' WHERE id = 's1'",
					id,
				);
				const email = {} as unknown as SendEmail;
				await runSentCopy({ store, bucket: env.BLOBS, email, sendEnabled: true }, "s1");
				expect(store.one("SELECT 1 AS x FROM email WHERE id = ?", id)).toBeUndefined();
				const copy = store.one<{ sent_copy_id: string }>(
					"SELECT sent_copy_id FROM outbox WHERE id = 's1'",
				)?.sent_copy_id;
				const kw = store
					.all<{ k: string }>(
						"SELECT keyword AS k FROM email_keyword WHERE email_id = ?",
						copy ?? "",
					)
					.map((r) => r.k)
					.sort();
				expect(kw).toEqual(draft ? ["$seen"] : ["$flagged", "$seen"]);
			});
		}
	});

	it("sends a Bcc-only message to its Bcc recipients only", () => {
		const bytes = mime(null);
		const env2 = { ...ENVELOPE, rcptTo: [{ email: "hidden@example.com", parameters: null }] };
		const msg = builderFromSnapshot(bytes, parseEmail(bytes), env2) as unknown as Args;
		expect(msg.to).toBeUndefined();
		expect(msg.cc).toBeUndefined();
		expect(msg.bcc).toEqual(["hidden@example.com"]);
	});
});

describe("P2-5: iTIP revision and organizer edges", () => {
	const ME = new Set(["alex@household.test"]);
	const ORG = "org@example.org";
	const DENVER = [
		"BEGIN:VTIMEZONE",
		"TZID:America/Denver",
		"BEGIN:STANDARD",
		"DTSTART:19701101T020000",
		"RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
		"TZOFFSETFROM:-0600",
		"TZOFFSETTO:-0700",
		"END:STANDARD",
		"BEGIN:DAYLIGHT",
		"DTSTART:19700308T020000",
		"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
		"TZOFFSETFROM:-0700",
		"TZOFFSETTO:-0600",
		"END:DAYLIGHT",
		"END:VTIMEZONE",
	];
	const cal = (method: string | null, ...events: string[][]) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			...(method ? [`METHOD:${method}`] : []),
			...DENVER,
			...events.flatMap((e) => ["BEGIN:VEVENT", ...e, "END:VEVENT"]),
			"END:VCALENDAR",
			"",
		].join("\r\n");
	const vevent = (
		extra: string[],
		opts: { seq?: string; stamp?: string | null; org?: string } = {},
	) => [
		"UID:edge-1",
		...(opts.stamp === null ? [] : [`DTSTAMP:${opts.stamp ?? "20261201T000000Z"}`]),
		`SEQUENCE:${opts.seq ?? "0"}`,
		`ORGANIZER:mailto:${opts.org ?? ORG}`,
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:carol@example.org",
		...extra,
	];
	const series = [
		"DTSTART;TZID=America/Denver:20261207T100000",
		"DURATION:PT1H",
		"RRULE:FREQ=DAILY;COUNT=5",
		"SUMMARY:Standup",
	];
	const stored = cal(null, vevent(series));

	it("ignores a message without a UTC DTSTAMP", () => {
		const r = applyIncoming(cal("REQUEST", vevent(series, { stamp: null })), ORG, ME, stored);
		expect(r).toMatchObject({ action: "ignore", detail: "missing or non-UTC DTSTAMP" });
		const local = cal("REQUEST", vevent(series, { stamp: "20261202T000000" }));
		expect(applyIncoming(local, ORG, ME, stored).action).toBe("ignore");
	});

	it("matches a RECURRENCE-ID written in UTC and in its TZID", () => {
		const cancel = cal(
			"CANCEL",
			vevent(["RECURRENCE-ID:20261208T170000Z", "STATUS:CANCELLED"], { stamp: "20261202T000000Z" }),
		);
		const c = applyIncoming(cancel, ORG, ME, stored);
		expect(c.action).toBe("update");
		if (c.action === "ignore") return;
		expect(c.applied).toEqual([
			{ method: "CANCEL", rid: "20261208T170000Z", rev: { seq: 0, dtstamp: "20261202T000000Z" } },
		]);
		const history: History = {
			cancels: new Map([["20261208T170000Z", c.applied[0]?.rev ?? { seq: 0, dtstamp: "" }]]),
			replies: new Map(),
		};
		// A delayed override for the same instance, written in local time, stays canceled.
		const late = cal(
			"REQUEST",
			vevent(
				[
					"RECURRENCE-ID;TZID=America/Denver:20261208T100000",
					"DTSTART;TZID=America/Denver:20261208T110000",
					"DURATION:PT1H",
					"SUMMARY:Moved",
				],
				{ stamp: "20261201T120000Z" },
			),
		);
		expect(applyIncoming(late, ORG, ME, (c as { data: string }).data, history)).toMatchObject({
			action: "ignore",
			detail: "older than a CANCEL",
		});
	});

	it("needs every component to name the same organizer and UID", () => {
		const smuggled = cal(
			"REQUEST",
			vevent(series),
			vevent(["RECURRENCE-ID:20261208T170000Z", "DTSTART:20261208T170000Z", "DURATION:PT1H"], {
				org: "mallory@example.com",
			}),
		);
		expect(applyIncoming(smuggled, ORG, ME, stored)).toMatchObject({ action: "ignore" });
		const otherUid = cal(
			"REQUEST",
			vevent(series),
			vevent(["RECURRENCE-ID:20261208T170000Z", "DTSTART:20261208T170000Z"]).map((l) =>
				l === "UID:edge-1" ? "UID:edge-2" : l,
			),
		);
		expect(applyIncoming(otherUid, ORG, ME, stored)).toMatchObject({
			action: "ignore",
			detail: "components disagree on UID",
		});
	});

	it("ignores a non-integer SEQUENCE and records a whole-number revision", () => {
		const odd = cal("REQUEST", vevent(series, { seq: "1.5" }));
		expect(applyIncoming(odd, ORG, ME, stored)).toMatchObject({
			action: "ignore",
			detail: "SEQUENCE is not an integer",
		});
		expect(Number.isInteger(messageRevision(odd).seq)).toBe(true);
	});

	it("rejects concatenated VCALENDARs", () => {
		const two = stored + stored.replace("UID:edge-1", "UID:edge-1");
		expect(() => parseCal(two)).toThrow("more than one VCALENDAR");
		expect(readICal(two)).toBe("one VCALENDAR per resource");
	});

	it("ignores a CANCEL for our own event and one older than a CANCEL already applied", () => {
		const ours = cal(null, vevent(series, { org: "alex@household.test" }));
		const spoofed = cal("CANCEL", vevent(["STATUS:CANCELLED"], { org: "alex@household.test" }));
		expect(applyIncoming(spoofed, "alex@household.test", ME, ours)).toMatchObject({
			action: "ignore",
			detail: "we are the organizer",
		});
		const cancel = cal(
			"CANCEL",
			vevent(["STATUS:CANCELLED"], { seq: "0", stamp: "20261201T000000Z" }),
		);
		const history: History = {
			cancels: new Map([["", { seq: 3, dtstamp: "20261203T000000Z" }]]),
			replies: new Map(),
		};
		expect(applyIncoming(cancel, ORG, ME, stored, history).action).toBe("ignore");
		// An applied CANCEL carries its revision onto the stored event.
		const newer = cal(
			"CANCEL",
			vevent(["STATUS:CANCELLED"], { seq: "2", stamp: "20261204T000000Z" }),
		);
		const r = applyIncoming(newer, ORG, ME, stored);
		expect(r.action === "update" && r.data).toContain("SEQUENCE:2");
		expect(r.action === "update" && r.data).toContain("DTSTAMP:20261204T000000Z");
	});

	it("starts a new invitation clean: no organizer alarms, scheduling hints or preset answer", () => {
		const req = cal(
			"REQUEST",
			vevent([...series, "BEGIN:VALARM", "ACTION:AUDIO", "TRIGGER:-PT1M", "END:VALARM"]).map((l) =>
				l.startsWith("ATTENDEE;PARTSTAT=NEEDS-ACTION")
					? "ATTENDEE;PARTSTAT=ACCEPTED;SCHEDULE-AGENT=NONE:mailto:alex@household.test"
					: l,
			),
		);
		const r = applyIncoming(req, ORG, ME, null);
		expect(r.action).toBe("create");
		if (!("data" in r)) return;
		expect(r.data).not.toContain("VALARM");
		expect(r.data).not.toContain("SCHEDULE-AGENT");
		expect(r.data).toMatch(/ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household\.test/);
	});

	it("accepts only defined PARTSTAT values in a REPLY", () => {
		const ours = cal(null, vevent(series, { org: "alex@household.test" }));
		const reply = (ps: string) =>
			cal(null, [
				"UID:edge-1",
				"DTSTAMP:20261202T000000Z",
				"SEQUENCE:0",
				"ORGANIZER:mailto:alex@household.test",
				`ATTENDEE;PARTSTAT=${ps}:mailto:carol@example.org`,
			]).replace("PRODID:-//t//EN", "PRODID:-//t//EN\r\nMETHOD:REPLY");
		expect(applyIncoming(reply("X-OWNED"), "carol@example.org", ME, ours).action).toBe("ignore");
		expect(applyIncoming(reply("DECLINED"), "carol@example.org", ME, ours).action).toBe("update");
	});

	it("caps attendees the server schedules for and batches iTIP mail", async () => {
		await runInDurableObject(namedStub(env, "sec-itip-cap"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store.as("owner"), "alex", ["alex@household.test"]);
			const event = (n: number, uid: string) =>
				cal(null, [
					`UID:${uid}`,
					"DTSTAMP:20261201T000000Z",
					"DTSTART:20261210T170000Z",
					"DURATION:PT1H",
					"SUMMARY:Big",
					"ORGANIZER:mailto:alex@household.test",
					...Array.from({ length: n }, (_, i) => `ATTENDEE:mailto:p${i}@example.org`),
				]);
			const put = (name: string, body: string) =>
				h.handle({
					method: "PUT",
					path: `/dav/calendars/alex/default/${name}`,
					headers: { "content-type": "text/calendar" },
					body,
				});
			const tooMany = put("big.ics", event(MAX_ATTENDEES + 1, "big-1"));
			expect(tooMany.status).toBe(403);
			expect(tooMany.body).toContain("max-attendees-per-instance");
			expect(put("ok.ics", event(60, "ok-1")).status).toBe(201);
			const rows = store.all<{ recipients: string }>(
				"SELECT recipients FROM itip_message WHERE direction = 'out' AND uid = 'ok-1'",
			);
			expect(rows.map((r) => JSON.parse(r.recipients).length).sort()).toEqual([10, 50]);
		});
	});
});

describe("P1-7: backup and restore at scale, and R2 contents are not trusted as SQL", () => {
	it("checkpoints large WITHOUT ROWID and rowid tables by key, and restores them exactly", async () => {
		let manifest: Manifest | null = null;
		let digest: Record<string, string> = {};
		await runInDurableObject(namedStub(env, "p17-src"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.epoch();
			const sql = state.storage.sql;
			state.storage.transactionSync(() => {
				for (let i = 0; i < 12_000; i++)
					sql.exec(
						"INSERT INTO email_keyword (email_id, keyword) VALUES (?, ?)",
						`e${String(i).padStart(6, "0")}`,
						i % 2 ? "$seen" : "$flagged",
					);
			});
			manifest = await writeCheckpoint(sql, env.BLOBS, {
				accountId: "alex",
				epoch: "p17",
				schemaVersion: 1,
				journalId: 0,
			});
			digest = await tableDigest(sql);
		});
		const m = manifest as unknown as Manifest;
		expect(m.files.filter((f) => f.table === "email_keyword").map((f) => f.rows)).toEqual([
			5000, 5000, 2000,
		]);
		await runInDurableObject(namedStub(env, "p17-dst"), async (_i, state) => {
			const version = migrate(state.storage);
			wipe(state.storage);
			await loadCheckpoint(state.storage, env.BLOBS, m, version, "alex");
			expect(await tableDigest(state.storage.sql)).toEqual(digest);
		});
	});

	const tamper = async (
		name: string,
		o: { column?: string; file?: { key: string; table: string }; accountId?: string } = {},
	) => {
		const prefix = checkpointPrefix("p17t", 0);
		const head = ["email_id", o.column ?? "keyword"];
		const bytes = new TextEncoder().encode(`${JSON.stringify(head)}\n["e1","$seen"]\n`);
		const key = `${prefix}email_keyword.00000.jsonl`;
		await env.BLOBS.put(key, bytes);
		const sha256 = await sha256Hex(bytes);
		const m: Manifest = {
			format: 1,
			accountId: o.accountId ?? "alex",
			epoch: "p17t",
			schemaVersion: 1,
			journalId: 0,
			createdAt: new Date().toISOString(),
			files: [{ key, table: "email_keyword", rows: 1, sha256 }],
		};
		if (o.file) {
			await env.BLOBS.put(o.file.key, bytes);
			m.files.push({ ...o.file, rows: 1, sha256 });
		}
		return runInDurableObject(namedStub(env, name), async (_i, state) => {
			const version = migrate(state.storage);
			return loadCheckpoint(state.storage, env.BLOBS, m, version, "alex").then(
				() => "loaded",
				(e: Error) => e.message,
			);
		});
	};

	it("refuses checkpoint names that aren't this schema's tables and columns", async () => {
		expect(await tamper("p17-ok")).toBe("loaded");
		expect(
			await tamper("p17-col", { column: 'keyword") VALUES (1,2); DROP TABLE email; --' }),
		).toContain("columns don't match");
		expect(
			await tamper("p17-tab", {
				file: { key: `${checkpointPrefix("p17t", 0)}x.00000.jsonl`, table: "email; --" },
			}),
		).toContain("unknown table");
		expect(
			await tamper("p17-key", { file: { key: "receipt/x.jsonl", table: "email_keyword" } }),
		).toContain("outside");
		expect(await tamper("p17-acct", { accountId: "someone-else" })).toContain("for account");
	});

	it("replays only single writes to journaled tables", async () => {
		for (const [n, stmt] of [
			[1, "DROP TABLE email"],
			[2, "INSERT INTO email_keyword (email_id, keyword) VALUES (?, ?); DROP TABLE email"],
			[3, "INSERT INTO backup_state (key, value) VALUES (?, ?)"],
		] as const) {
			const epoch = `p17j${n}`;
			const line = JSON.stringify([1, stmt, ["a", "b"], 1]);
			const bytes = new TextEncoder().encode(`${line}\n`);
			await env.BLOBS.put(journalKey(epoch, 1, 1), bytes, {
				customMetadata: { sha256: await sha256Hex(bytes) },
			});
			const err = await runInDurableObject(namedStub(env, `p17-j${n}`), async (_i, state) => {
				migrate(state.storage);
				return applyJournal(state.storage, env.BLOBS, epoch, 0).then(
					() => "applied",
					(e: Error) => e.message,
				);
			});
			expect(err).toContain("not a journaled write");
		}
	});

	it("lists journal files after a watermark without listing the epoch", async () => {
		for (const [a, b] of [
			[1, 5],
			[6, 9],
			[10, 12],
		] as const)
			await env.BLOBS.put(journalKey("p17l", a, b), "x");
		expect((await listJournal(env.BLOBS, "p17l", 9)).map((f) => f.from)).toEqual([10]);
		expect((await listJournal(env.BLOBS, "p17l", 0)).map((f) => f.from)).toEqual([1, 6, 10]);
	});

	it("hashes raw body bytes without decoding the body", async () => {
		const body = new Uint8Array(3 * 1024 * 1024);
		for (let i = 0; i < body.length; i++) body[i] = i % 251;
		const head = (extra: string) =>
			new TextEncoder().encode(`${extra}From: a@x\r\nSubject: big\r\n\r\n`);
		const msg = (extra: string) => {
			const h = head(extra);
			const out = new Uint8Array(h.length + body.length);
			out.set(h);
			out.set(body, h.length);
			return out;
		};
		const a = await contentHash(msg("Received: from a\r\n"));
		expect(await contentHash(msg("Received: from b\r\n"))).toBe(a);
		const kept = new TextEncoder().encode("From: a@x\nSubject: big\n\n");
		const expected = new Uint8Array(kept.length + body.length);
		expected.set(kept);
		expected.set(body, kept.length);
		expect(a).toBe(await sha256Hex(expected));
	});

	it("rejects a restore epoch that isn't an epoch", async () => {
		const res = await exports.default.fetch(
			new Request("https://mail.example/admin/restore", {
				method: "POST",
				headers: { "content-type": "application/json", ...(await accessHeaders()) },
				body: JSON.stringify({ target: "p17-restore", epoch: "../receipt" }),
			}),
		);
		expect(res.status).toBe(400);
	});
});

describe("P1-8: counts, indexes and limits that hold at 300k messages", () => {
	const truth = (sql: SqlStorage) =>
		sql
			.exec(
				`SELECT em.mailbox_id AS m, e.thread_id AS t, COUNT(*) AS emails, SUM(k.email_id IS NULL) AS unread
				FROM email_mailbox em JOIN email e ON e.id = em.email_id
				LEFT JOIN email_keyword k ON k.email_id = em.email_id AND k.keyword = '$seen'
				GROUP BY 1, 2 ORDER BY 1, 2`,
			)
			.toArray();
	const kept = (sql: SqlStorage) =>
		sql
			.exec(
				"SELECT mailbox_id AS m, thread_id AS t, emails, unread FROM mailbox_thread ORDER BY 1, 2",
			)
			.toArray();

	it("keeps mailbox_thread equal to a full recount through every kind of change", async () => {
		await runInDurableObject(namedStub(env, "p18-counts"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const sql = state.storage.sql;
			const bytes = raw(["From: a@x", "Subject: s", "Message-ID: <c1@x>", "", "hi"]);
			const blobId = await writeBlob(env.BLOBS, bytes);
			const parsed = parseEmail(bytes);
			const ids: string[] = [];
			store.tx(() => {
				for (let i = 0; i < 6; i++)
					ids.push(
						insertEmail(store, {
							blobId,
							receiptId: null,
							parsed,
							receivedAt: 1000 + i,
							mailboxIds: i % 2 ? ["mb-a", "mb-b"] : ["mb-a"],
							keywords: i % 3 ? [] : ["$seen"],
						}),
					);
			});
			expect(kept(sql)).toEqual(truth(sql));
			store.tx(() => {
				store.run(
					"INSERT INTO email_keyword (email_id, keyword) VALUES (?, '$seen')",
					ids[1] as string,
				);
				store.run(
					"DELETE FROM email_keyword WHERE email_id = ? AND keyword = '$seen'",
					ids[0] as string,
				);
				store.run(
					"DELETE FROM email_mailbox WHERE email_id = ? AND mailbox_id = 'mb-b'",
					ids[3] as string,
				);
				store.run(
					"INSERT INTO email_mailbox (email_id, mailbox_id) VALUES (?, 'mb-c')",
					ids[4] as string,
				);
				destroyEmailRow(store, ids[5] as string);
			});
			expect(kept(sql)).toEqual(truth(sql));
			const plan = (q: string) =>
				sql
					.exec(`EXPLAIN QUERY PLAN ${q}`)
					.toArray()
					.map((r) => String(r.detail))
					.join(" | ");
			expect(plan("DELETE FROM thread_key WHERE thread_id = 'x'")).toContain("thread_key_thread");
			expect(
				plan("SELECT 1 FROM recipient_status WHERE rcpt = 'a@x' COLLATE NOCASE LIMIT 1"),
			).toContain("recipient_status_rcpt");
		});
	});

	it("rebuilds mailbox_thread when a checkpoint loads", async () => {
		let m: Manifest | null = null;
		let before: unknown[] = [];
		await runInDurableObject(namedStub(env, "p18-ckpt-src"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const bytes = raw(["From: a@x", "Subject: s", "Message-ID: <c2@x>", "", "hi"]);
			const blobId = await writeBlob(env.BLOBS, bytes);
			store.tx(() => {
				for (let i = 0; i < 3; i++)
					insertEmail(store, {
						blobId,
						receiptId: null,
						parsed: parseEmail(bytes),
						receivedAt: i,
						mailboxIds: ["mb-a"],
						keywords: i ? [] : ["$seen"],
					});
			});
			before = kept(state.storage.sql);
			m = await writeCheckpoint(state.storage.sql, env.BLOBS, {
				accountId: "alex",
				epoch: "p18",
				schemaVersion: 13,
				journalId: 0,
			});
		});
		expect((m as unknown as Manifest).files.some((f) => f.table === "mailbox_thread")).toBe(false);
		await runInDurableObject(namedStub(env, "p18-ckpt-dst"), async (_i, state) => {
			const version = migrate(state.storage);
			wipe(state.storage);
			await loadCheckpoint(state.storage, env.BLOBS, m as unknown as Manifest, version, "alex");
			expect(kept(state.storage.sql)).toEqual(before);
		});
	});

	it("refuses ids: null past maxObjectsInGet, and bounds a /changes read", async () => {
		await runInDurableObject(namedStub(env, "p18-limits"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const old = store.state("Thread");
			store.tx(() => {
				for (let i = 0; i < 501; i++) {
					store.run("INSERT INTO thread (id, created_at) VALUES (?, 0)", `t${i}`);
					store.change("Thread", "t0", "u");
				}
			});
			const r = await namedStub(env, "p18-limits").jmap(
				{
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
					methodCalls: [["Thread/get", { accountId: "alex", ids: null }, "0"]],
				},
				{ kind: "owner" },
			);
			expect(JSON.stringify(r)).toContain("requestTooLarge");
			// 501 changes to one id: a window of 4 rows reports more to come.
			const c = changesFor(store, "Thread", { sinceState: old, maxChanges: 1 });
			expect(c.hasMoreChanges).toBe(true);
			expect(c.updated).toEqual(["t0"]);
		});
	});
});

describe("P1-9: one expansion per object per request", () => {
	it("lists unbounded weekly series without re-expanding each one", {
		timeout: 30_000,
	}, async () => {
		await runInDurableObject(namedStub(env, "p19-weekly"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store.as("owner"), "alex", ["alex@household.test"]);
			for (let i = 0; i < 20; i++) {
				const body = [
					"BEGIN:VCALENDAR",
					"VERSION:2.0",
					"PRODID:-//t//EN",
					"BEGIN:VEVENT",
					`UID:w${i}`,
					"DTSTAMP:20261201T000000Z",
					`DTSTART:20200106T${String(10 + (i % 8)).padStart(2, "0")}0000Z`,
					"DURATION:PT30M",
					"RRULE:FREQ=WEEKLY",
					"SUMMARY:Weekly",
					"END:VEVENT",
					"END:VCALENDAR",
					"",
				].join("\r\n");
				const r = h.handle({
					method: "PUT",
					path: `/dav/calendars/alex/default/w${i}.ics`,
					headers: { "content-type": "text/calendar" },
					body,
				});
				expect(r.status).toBe(201);
			}
			const events = h.events(Date.UTC(2027, 0, 4), Date.UTC(2027, 0, 11));
			expect(events).toHaveLength(20);
			expect(events.every((e) => !e.incomplete && e.ics.includes("RECURRENCE-ID"))).toBe(true);
		});
	});
});

describe("P2-6: DAV path segments and query loading", () => {
	it("refuses . and .. as collection and object names", async () => {
		await runInDurableObject(namedStub(env, "p26-dots"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store.as("owner"), "alex", ["alex@household.test"]);
			const body =
				"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:d1\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:20261210T170000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
			for (const path of [
				"/dav/calendars/alex/default/.",
				"/dav/calendars/alex/default/..",
				"/dav/calendars/alex/../x.ics",
				"/dav/calendars/alex/./x.ics",
			]) {
				const r = h.handle({
					method: "PUT",
					path,
					headers: { "content-type": "text/calendar" },
					body,
				});
				expect(r.status, path).toBeGreaterThanOrEqual(400);
			}
			expect(
				h.handle({ method: "MKCALENDAR", path: "/dav/calendars/alex/../", headers: {}, body: "" })
					.status,
			).toBeGreaterThanOrEqual(400);
		});
	});
});

describe("P2-8: JMAP limits", () => {
	const call = async (object: string, methodCalls: unknown[]) =>
		JSON.stringify(
			await namedStub(env, object).jmap(
				{ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls },
				{ kind: "owner" },
			),
		);

	it("refuses non-integer paging and NUL in search text", async () => {
		const nan = await call("p28-a", [
			["Email/query", { accountId: "alex", limit: Number.NaN }, "0"],
			["Email/query", { accountId: "alex", position: 1.5 }, "1"],
			["Mailbox/query", { accountId: "alex", limit: -1 }, "2"],
			["Email/query", { accountId: "alex", filter: { text: 'a\u0000b"c' } }, "3"],
		]);
		expect(nan.match(/invalidArguments/g)?.length).toBe(3);
		expect(nan).not.toContain("serverFail");
	});

	it("enforces maxObjectsInSet", async () => {
		const destroy = Array.from({ length: 501 }, (_, i) => `m${i}`);
		expect(await call("p28-b", [["Mailbox/set", { accountId: "alex", destroy }, "0"]])).toContain(
			"requestTooLarge",
		);
	});

	it("caps a chunked request body without Content-Length", async () => {
		const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(c) {
				if (sent++ > 11) c.close();
				else c.enqueue(chunk);
			},
		});
		const res = await exports.default.fetch(
			new Request("https://mail.example/jmap/api", {
				method: "POST",
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				body,
				duplex: "half",
			} as RequestInit),
		);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("maxSizeRequest");
	});
});

describe("P2-9: replica and quarantined objects refuse live requests", () => {
	const owner = { kind: "owner" } as const;
	const using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
	const setMode = (name: string, mode: string) =>
		runInDurableObject(namedStub(env, name), async (_i, state) => {
			migrate(state.storage);
			state.storage.sql.exec(
				"INSERT INTO backup_state (key, value) VALUES ('mode', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				mode,
			);
		});
	const fails = (p: Promise<unknown>) =>
		p.then(
			() => "ok",
			(e: Error) => e.message,
		);

	it("lets a quarantined restore be read but not written", async () => {
		await setMode("p29-q", "quarantine");
		const q = namedStub(env, "p29-q");
		expect(
			await fails(
				q.jmap({ using, methodCalls: [["Mailbox/get", { accountId: "alex" }, "0"]] }, owner),
			),
		).toBe("ok");
		expect(
			await fails(
				q.jmap(
					{ using, methodCalls: [["Mailbox/set", { accountId: "alex", destroy: ["x"] }, "0"]] },
					owner,
				),
			),
		).toContain("quarantine");
		expect(await fails(q.recordForward("r1", "accepted"))).toContain("quarantine");
		expect(
			await fails(
				q.dav({
					method: "DELETE",
					path: "/dav/calendars/alex/default/x.ics",
					headers: {},
					body: "",
				}),
			),
		).toContain("quarantine");
	});

	it("refuses everything live on a replica", async () => {
		await setMode("p29-r", "replica");
		const r = namedStub(env, "p29-r");
		expect(
			await fails(
				r.jmap({ using, methodCalls: [["Mailbox/get", { accountId: "alex" }, "0"]] }, owner),
			),
		).toContain("replica");
		expect(await fails(r.registerUpload("b1", "text/plain", 1))).toContain("replica");
	});
});

describe("P3: hygiene", () => {
	const using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
	const owner = { kind: "owner" } as const;

	it("keeps creation-id lookalikes in text and dedupes keywords by case", async () => {
		const r = (await namedStub(env, "p3-ids").jmap(
			{
				using,
				methodCalls: [
					["Mailbox/set", { accountId: "alex", create: { k1: { name: "Box" } } }, "0"],
					["Mailbox/set", { accountId: "alex", create: { k2: { name: "#k1" } } }, "1"],
					[
						"Email/set",
						{
							accountId: "alex",
							create: {
								e: {
									from: [{ email: "alex@household.test" }],
									mailboxIds: { "#k1": true },
									keywords: { $Seen: true, $seen: true },
									subject: "#k1",
									bodyValues: { b: { value: "#k1" } },
									textBody: [{ partId: "b", type: "text/plain" }],
								},
							},
						},
						"2",
					],
					[
						"Email/get",
						{ accountId: "alex", ids: ["#e"], properties: ["subject", "keywords"] },
						"3",
					],
					["Mailbox/get", { accountId: "alex", ids: ["#k2"], properties: ["name"] }, "4"],
				],
			},
			owner,
		)) as { body: string };
		const out = JSON.parse(r.body) as { methodResponses: [string, Args, string][] };
		const get = out.methodResponses.find((m) => m[2] === "3")?.[1] as { list: Args[] };
		expect(get.list[0]).toMatchObject({ subject: "#k1", keywords: { $seen: true } });
		const box = out.methodResponses.find((m) => m[2] === "4")?.[1] as { list: Args[] };
		expect(box.list[0]?.name).toBe("#k1");
	});

	it("folds by UTF-8 bytes without splitting a character", () => {
		const line = writeProp({
			name: "SUMMARY",
			params: [],
			value: "é".repeat(60) + "😀".repeat(10),
		});
		for (const l of line.split("\r\n"))
			expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
		expect(line.replace(/\r\n /g, "")).toBe(`SUMMARY:${"é".repeat(60)}${"😀".repeat(10)}`);
	});

	it("keeps two mailed UIDs that clean up the same way apart, and finds events before 1970", async () => {
		await runInDurableObject(namedStub(env, "p3-uids"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store.as("owner"), "alex", ["alex@household.test"]);
			const invite = (uid: string, start: string) =>
				[
					"BEGIN:VCALENDAR",
					"VERSION:2.0",
					"PRODID:-//t//EN",
					"METHOD:REQUEST",
					"BEGIN:VEVENT",
					`UID:${uid}`,
					"DTSTAMP:20261201T000000Z",
					`DTSTART:${start}`,
					"DURATION:PT1H",
					"ORGANIZER:mailto:org@example.org",
					"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
					"END:VEVENT",
					"END:VCALENDAR",
					"",
				].join("\r\n");
			expect(h.applyItip(invite("a/b", "19650101T100000Z"), "org@example.org", null).action).toBe(
				"create",
			);
			expect(h.applyItip(invite("a?b", "19650102T100000Z"), "org@example.org", null).action).toBe(
				"create",
			);
			const all = h.events(Date.UTC(1960, 0, 1), Date.UTC(1970, 0, 1));
			expect(all).toHaveLength(2);
		});
	});

	it("checks feedback context shape and keeps table rows single-line", () => {
		expect(parseFeedback({ title: "t", body: "b", context: ["x"] })).toMatch(/object/);
		const f = parseFeedback({ title: "t", body: "b", context: { app: "1.0\r\n| evil |" } });
		if (typeof f === "string") throw new Error(f);
		return issueRequest("o/r", "tok", f, owner)
			.json()
			.then((j) => {
				const body = (j as { body: string }).body;
				expect(body).toContain("| app | 1.0 / evil / |");
			});
	});

	it("limits feedback reports per hour", async () => {
		const stub = namedStub(env, "p3-feedback");
		const results: boolean[] = [];
		for (let i = 0; i < 11; i++) results.push(await stub.allowFeedback(1_000_000 + i));
		expect(results.filter(Boolean)).toHaveLength(10);
		expect(await stub.allowFeedback(1_000_000 + 3_600_001)).toBe(true);
	});
});

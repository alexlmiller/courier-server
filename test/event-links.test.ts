import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { parseCal } from "../src/dav/ical";
import { buildRequest, mailLinks, withMailLinks } from "../src/dav/scheduling";
import { acceptMessage } from "../src/ingest/accept";
import { handleIngestBatch } from "../src/ingest/queue";
import type { IngestMessage } from "../src/ingest/types";

const BASIC = `Basic ${btoa("alex:test-token")}`;
const CAL = "/dav/calendars/alex/default/";
const stub = () => env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));

function invite(uid: string, extra: string[] = []): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20261201T000000Z",
		"DTSTART:20261210T170000Z",
		"DTEND:20261210T180000Z",
		"SUMMARY:Planning",
		"SEQUENCE:0",
		"ORGANIZER:mailto:org@example.org",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
		...extra,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

async function deliver(uid: string, dmarc: string, ics: string): Promise<void> {
	const raw = new TextEncoder().encode(
		[
			`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=${dmarc} header.from=example.org`,
			"From: Org <org@example.org>",
			"To: alex@household.test",
			`Subject: Invitation ${uid}`,
			`Message-ID: <${uid}@example.org>`,
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"MIME-Version: 1.0",
			'Content-Type: multipart/alternative; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"You are invited.",
			"--b",
			"Content-Type: text/calendar; method=REQUEST; charset=UTF-8",
			"",
			ics.trimEnd(),
			"--b--",
			"",
		].join("\r\n"),
	);
	const rec = await acceptMessage(env, raw, {
		mailFrom: "org@example.org",
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const batch = {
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
	} as unknown as MessageBatch<IngestMessage>;
	await handleIngestBatch(batch, env, {} as ExecutionContext);
	for (let i = 0; i < 4; i++) {
		await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			state.storage.sql.exec("UPDATE job SET due_at = 0 WHERE state = 'pending'");
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub());
	}
}

type Responses = [string, Record<string, unknown>, string][];
async function jmap(methodCalls: unknown[]): Promise<Responses> {
	const res = await exports.default.fetch(
		new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: { authorization: "Bearer test-token", "content-type": "application/json" },
			body: JSON.stringify({
				using: [
					"urn:ietf:params:jmap:core",
					"urn:ietf:params:jmap:mail",
					"https://alexmiller.net/jmap/facts",
				],
				methodCalls,
			}),
		}),
	);
	expect(res.status).toBe(200);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

async function stored(name: string): Promise<string> {
	const res = await exports.default.fetch(
		new Request(`https://mail.test${CAL}${name}`, { headers: { authorization: BASIC } }),
	);
	return res.status === 200 ? res.text() : "";
}

describe("links between events and mail", () => {
	it("mail links are added, read, and never leave in an invitation", () => {
		const base = invite("l0").replace("METHOD:REQUEST\r\n", "");
		expect(withMailLinks(base, [])).toBe(base);
		const linked = withMailLinks(base, ["a b@example.org"]);
		expect(linked).toContain("LINK;LINKREL=related;VALUE=URI:mid:a%20b@example.org");
		expect(mailLinks(linked)).toEqual(["a b@example.org"]);
		expect(buildRequest(parseCal(linked), Date.now())).not.toContain("LINK");
	});

	it("an applied invitation links the event to its mail, and the Email names the event", async () => {
		// The sender's own mail link is dropped: it points into our mail, not theirs.
		await deliver(
			"l1",
			"pass",
			invite("l1", ["LINK;LINKREL=related;VALUE=URI:mid:other@ours.test"]),
		);
		const ics = await stored("l1.ics");
		expect(mailLinks(ics)).toEqual(["l1@example.org"]);

		const r = await jmap([
			[
				"Email/query",
				{ accountId: "alex", filter: { header: ["Message-ID", "<l1@example.org>"] } },
				"q",
			],
			[
				"Email/get",
				{
					accountId: "alex",
					"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
					properties: ["calendarEvent"],
				},
				"g",
			],
		]);
		const list = r.find((x) => x[2] === "g")?.[1].list as { calendarEvent: unknown }[];
		expect(list).toHaveLength(1);
		expect(list[0]?.calendarEvent).toMatchObject({
			uid: "l1",
			method: "REQUEST",
			applied: true,
			calendar: "default",
			name: "l1.ics",
		});

		// The applied invitation alerts as one, and the refused one below does not.
		const kinds = await runInDurableObject(stub(), async (_i: AccountDO, state) =>
			state.storage.sql
				.exec<{ payload: string }>("SELECT payload FROM job WHERE kind = 'alert'")
				.toArray()
				.map((j) => JSON.parse(j.payload) as { emailId: string; kind: string }),
		);
		const id = ((r.find((x) => x[2] === "q")?.[1].ids ?? []) as string[])[0];
		expect(kinds.filter((k) => k.emailId === id).map((k) => k.kind)).toEqual(["invite"]);

		// An update keeps the link to the first message.
		await deliver("l1b", "pass", invite("l1").replace("SEQUENCE:0", "SEQUENCE:1"));
		expect(mailLinks(await stored("l1.ics"))).toEqual(["l1@example.org"]);
	});

	it("a refused invitation is named on its Email with the reason, and other mail has null", async () => {
		await deliver("l2", "fail", invite("l2"));
		const r = await jmap([
			[
				"Email/query",
				{ accountId: "alex", filter: { header: ["Message-ID", "l2@example.org"] } },
				"q",
			],
			[
				"Email/get",
				{
					accountId: "alex",
					"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
					properties: ["calendarEvent"],
				},
				"g",
			],
			["Email/query", { accountId: "alex", filter: { header: ["Subject", "x"] } }, "bad"],
		]);
		const list = r.find((x) => x[2] === "g")?.[1].list as {
			calendarEvent: Record<string, unknown>;
		}[];
		expect(list[0]?.calendarEvent).toMatchObject({ applied: false, calendar: null, name: null });
		expect(String(list[0]?.calendarEvent.detail)).toContain("dmarc=fail");
		expect(r.find((x) => x[2] === "bad")?.[0]).toBe("error");
	});
});

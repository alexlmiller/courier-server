import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { applyIncoming, scheduleDelete, schedulePut } from "../src/dav/scheduling";
import { acceptMessage } from "../src/ingest/accept";
import { handleIngestBatch } from "../src/ingest/queue";
import type { IngestMessage } from "../src/ingest/types";
import { parseEmail } from "../src/mailcore";

const ME = new Set(["alex@household.test"]);
const NOW = Date.UTC(2026, 11, 5, 12);
const BASIC = `Basic ${btoa("alex:test-token")}`;
const CAL = "/dav/calendars/alex/default/";

function event(opts: {
	uid?: string;
	organizer: string;
	attendees: [string, string][];
	summary?: string;
	seq?: number;
	method?: string;
	extra?: string[];
}): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		...(opts.method ? [`METHOD:${opts.method}`] : []),
		"BEGIN:VEVENT",
		`UID:${opts.uid ?? "ev-1"}`,
		"DTSTAMP:20261201T000000Z",
		"DTSTART:20261210T170000Z",
		"DTEND:20261210T180000Z",
		`SUMMARY:${opts.summary ?? "Planning"}`,
		`SEQUENCE:${opts.seq ?? 0}`,
		`ORGANIZER;CN=Org:mailto:${opts.organizer}`,
		...opts.attendees.map(
			([a, ps]) => `ATTENDEE;CN="Last, First";PARTSTAT=${ps};RSVP=TRUE:mailto:${a}`,
		),
		...(opts.extra ?? []),
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT10M",
		"DESCRIPTION:soon",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

describe("implicit scheduling", () => {
	const mine = "alex@household.test";

	it("invites on create, raises SEQUENCE on a significant change, cancels removed attendees", () => {
		const v1 = event({
			organizer: mine,
			attendees: [
				[mine, "ACCEPTED"],
				["bo@example.org", "NEEDS-ACTION"],
				["cy@example.org", "NEEDS-ACTION"],
			],
		});
		const created = schedulePut(null, v1, ME, NOW);
		expect(created.data).toBe(v1);
		expect(created.messages).toHaveLength(1);
		const req = created.messages[0];
		expect(req?.method).toBe("REQUEST");
		expect(req?.recipients.sort()).toEqual(["bo@example.org", "cy@example.org"]);
		expect(req?.ics).toContain("METHOD:REQUEST");
		expect(req?.ics).not.toContain("VALARM");
		expect(req?.ics).toContain('CN="Last, First"');

		// A PARTSTAT change from the organizer's side isn't significant.
		const same = event({
			organizer: mine,
			attendees: [
				[mine, "ACCEPTED"],
				["bo@example.org", "ACCEPTED"],
				["cy@example.org", "NEEDS-ACTION"],
			],
		});
		expect(schedulePut(v1, same, ME, NOW).messages).toHaveLength(0);

		const moved = event({
			organizer: mine,
			summary: "Planning (moved)",
			attendees: [
				[mine, "ACCEPTED"],
				["bo@example.org", "NEEDS-ACTION"],
			],
		});
		const out = schedulePut(v1, moved, ME, NOW);
		expect(out.data).toContain("SEQUENCE:1");
		expect(out.messages.map((m) => m.method).sort()).toEqual(["CANCEL", "REQUEST"]);
		const cancel = out.messages.find((m) => m.method === "CANCEL");
		expect(cancel?.recipients).toEqual(["cy@example.org"]);
		expect(cancel?.ics).toContain("STATUS:CANCELLED");
		expect(cancel?.ics).not.toContain("bo@example.org");
	});

	it("replies when our PARTSTAT changes and declines on delete", () => {
		const invited = event({
			organizer: "org@example.org",
			attendees: [
				[mine, "NEEDS-ACTION"],
				["bo@example.org", "ACCEPTED"],
			],
		});
		expect(schedulePut(null, invited, ME, NOW).messages).toHaveLength(0);
		const accepted = invited.replace(
			`PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${mine}`,
			`PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:${mine}`,
		);
		const out = schedulePut(invited, accepted, ME, NOW);
		expect(out.messages).toHaveLength(1);
		const reply = out.messages[0];
		expect(reply?.method).toBe("REPLY");
		expect(reply?.recipients).toEqual(["org@example.org"]);
		expect(reply?.partstat).toBe("ACCEPTED");
		expect(reply?.ics).toContain("METHOD:REPLY");
		expect(reply?.ics).not.toContain("bo@example.org");
		expect(reply?.ics).not.toContain("RSVP");

		const del = scheduleDelete(accepted, ME, NOW, true);
		expect(del[0]?.partstat).toBe("DECLINED");
		expect(del[0]?.ics).toContain("PARTSTAT=DECLINED");
		expect(scheduleDelete(accepted, ME, NOW, false)).toHaveLength(0);
		const org = event({ organizer: mine, attendees: [["bo@example.org", "ACCEPTED"]] });
		expect(scheduleDelete(org, ME, NOW, true)[0]?.method).toBe("CANCEL");
	});

	it("applies incoming REQUEST, REPLY and CANCEL only from the right sender", () => {
		const req = event({
			organizer: "org@example.org",
			attendees: [[mine, "NEEDS-ACTION"]],
			method: "REQUEST",
		});
		expect(applyIncoming(req, "mallory@example.com", ME, null).action).toBe("ignore");
		const created = applyIncoming(req, "org@example.org", ME, null);
		expect(created.action).toBe("create");
		if (!("data" in created)) return;
		expect(created.data).not.toContain("METHOD");
		// The organizer's alarm isn't ours to keep.
		expect(created.data).not.toContain("BEGIN:VALARM");

		// Our answer and our own alarm survive a same-SEQUENCE resend; a new SEQUENCE resets the
		// answer and keeps the alarm.
		const ours = created.data
			.replace("PARTSTAT=NEEDS-ACTION", "PARTSTAT=ACCEPTED")
			.replace(
				"END:VEVENT",
				"BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nEND:VEVENT",
			);
		const again = applyIncoming(req, "org@example.org", ME, ours);
		expect(again.action === "update" && again.data).toContain("PARTSTAT=ACCEPTED");
		const bumped = event({
			organizer: "org@example.org",
			attendees: [[mine, "NEEDS-ACTION"]],
			method: "REQUEST",
			seq: 1,
			summary: "Moved",
		});
		const updated = applyIncoming(bumped, "org@example.org", ME, ours);
		expect(updated.action === "update" && updated.data).toContain("SUMMARY:Moved");
		expect(updated.action === "update" && updated.data).toContain("PARTSTAT=NEEDS-ACTION");
		expect(updated.action === "update" && updated.data).toContain("BEGIN:VALARM");
		const stale = applyIncoming(
			req,
			"org@example.org",
			ME,
			updated.action === "update" ? updated.data : "",
		);
		expect(stale.action).toBe("ignore");

		const cancel = applyIncoming(
			req.replace("METHOD:REQUEST", "METHOD:CANCEL"),
			"org@example.org",
			ME,
			ours,
		);
		expect(cancel.action === "update" && cancel.data).toContain("STATUS:CANCELLED");

		const mineEv = event({ organizer: mine, attendees: [["bo@example.org", "NEEDS-ACTION"]] });
		const reply = event({
			organizer: mine,
			attendees: [["bo@example.org", "TENTATIVE"]],
			method: "REPLY",
		});
		expect(applyIncoming(reply, "cy@example.org", ME, mineEv).action).toBe("ignore");
		const r = applyIncoming(reply, "bo@example.org", ME, mineEv);
		expect(r.action === "update" && r.data).toContain("PARTSTAT=TENTATIVE");
	});
});

async function dav(method: string, path: string, body = "", headers: Record<string, string> = {}) {
	return exports.default.fetch(
		new Request(`https://mail.test${path}`, {
			method,
			headers: { authorization: BASIC, "content-type": "application/xml", ...headers },
			...(body ? { body } : {}),
		}),
	);
}

const stub = () => env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));

async function drainJobs(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			state.storage.sql.exec("UPDATE job SET due_at = 0 WHERE state = 'pending'");
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub());
	}
}

async function itip(): Promise<Record<string, string | null>[]> {
	return runInDurableObject(stub(), async (_i: AccountDO, state) =>
		state.storage.sql
			.exec<Record<string, string | null>>(
				"SELECT direction, method, state, detail, email_id, submission_id, recipients FROM itip_message ORDER BY created_at, rowid",
			)
			.toArray(),
	);
}

describe("scheduling over CalDAV and iMIP", () => {
	it("advertises auto-schedule and the scheduling inbox", async () => {
		const opts = await dav("OPTIONS", "/dav/");
		expect(opts.headers.get("dav")).toContain("calendar-auto-schedule");
		const p = await (await dav("PROPFIND", "/dav/principals/alex/", "", { depth: "0" })).text();
		expect(p).toContain("<d:href>mailto:alex@household.test</d:href>");
		expect(p).toContain("/dav/calendars/alex/inbox/");
		const inbox = await dav("PROPFIND", "/dav/calendars/alex/inbox/", "", { depth: "0" });
		expect(await inbox.text()).toContain("<c:schedule-inbox/>");
	});

	it("sends an invitation through the outbox as iMIP", async () => {
		const body = event({
			uid: "out-1",
			organizer: "alex@household.test",
			attendees: [["bo@example.org", "NEEDS-ACTION"]],
		});
		const put = await dav("PUT", `${CAL}out-1.ics`, body, { "content-type": "text/calendar" });
		expect(put.status).toBe(201);
		await drainJobs();
		const out = (await itip()).find((r) => r.method === "REQUEST");
		expect(out?.state).toBe("queued");
		expect(out?.submission_id).toBeTruthy();
		const mime = await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			const row = state.storage.sql
				.exec<{ blob_id: string; state: string }>(
					"SELECT o.blob_id, o.state FROM outbox o WHERE o.id = ?",
					out?.submission_id ?? "",
				)
				.one();
			const obj = await env.BLOBS.get(`blob/${row.blob_id.slice(1)}`);
			return { state: row.state, text: await obj?.text() };
		});
		expect(mime.state).not.toBe("queued");
		const parsed = parseEmail(new TextEncoder().encode(mime.text ?? ""));
		expect(parsed.subject).toBe("Invitation: Planning");
		expect(parsed.parts.some((p) => p.type === "text/calendar")).toBe(true);
		expect(mime.text).toMatch(/method=REQUEST/i);
	});

	it("applies an authenticated invitation from mail and ignores a spoofed one", async () => {
		const deliver = async (from: string, dmarc: string, uid: string) => {
			const ics = event({
				uid,
				organizer: "org@example.org",
				attendees: [["alex@household.test", "NEEDS-ACTION"]],
				method: "REQUEST",
			});
			const raw = new TextEncoder().encode(
				[
					`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=${dmarc} header.from=${from.split("@")[1]}`,
					`From: Org <${from}>`,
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
				mailFrom: from,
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
		};
		await deliver("org@example.org", "pass", "in-1");
		await deliver("org@example.org", "fail", "in-2");
		await drainJobs();
		const inbound = (await itip()).filter((r) => r.direction === "in");
		expect(inbound.map((r) => r.state)).toEqual(["applied", "ignored"]);
		expect(inbound[1]?.detail).toContain("dmarc=fail");
		const got = await dav("GET", `${CAL}in-1.ics`);
		expect(got.status).toBe(200);
		expect(await got.text()).toContain("PARTSTAT=NEEDS-ACTION");
		expect((await dav("GET", `${CAL}in-2.ics`)).status).toBe(404);

		// Accepting it over CalDAV sends a REPLY to the organizer.
		const stored = await (await dav("GET", `${CAL}in-1.ics`)).text();
		const put = await dav(
			"PUT",
			`${CAL}in-1.ics`,
			stored.replace("PARTSTAT=NEEDS-ACTION", "PARTSTAT=ACCEPTED"),
			{ "content-type": "text/calendar" },
		);
		expect(put.status).toBe(204);
		await drainJobs();
		const reply = (await itip()).find((r) => r.method === "REPLY");
		expect(reply?.state).toBe("queued");
		expect(JSON.parse(reply?.recipients ?? "[]")).toEqual(["org@example.org"]);
	});

	it("holds invitations while sending is off", async () => {
		await runInDurableObject(stub(), async (instance: AccountDO) => {
			(instance as unknown as { env: Env }).env = {
				...env,
				SEND_ENABLED: "false",
			} as unknown as Env;
		});
		const body = event({
			uid: "off-1",
			organizer: "alex@household.test",
			attendees: [["bo@example.org", "NEEDS-ACTION"]],
		});
		expect(
			(await dav("PUT", `${CAL}off-1.ics`, body, { "content-type": "text/calendar" })).status,
		).toBe(201);
		await drainJobs();
		const row = (await itip()).filter((r) => r.method === "REQUEST").at(-1);
		expect(row?.state).toBe("blocked");
		expect(row?.submission_id).toBeNull();
	});
});

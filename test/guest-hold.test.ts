import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";

const BASIC = `Basic ${btoa("alex:test-token")}`;
const CAL = "/dav/calendars/alex/default/";
const ME = "alex@household.test";

function event(
	uid: string,
	o: { start?: string; attendees?: string[]; organizer?: string; mine?: string },
) {
	const organizer = o.organizer ?? ME;
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20261201T000000Z",
		`DTSTART:${o.start ?? "20261210T170000Z"}`,
		"DURATION:PT1H",
		"SUMMARY:Planning",
		"SEQUENCE:0",
		`ORGANIZER:mailto:${organizer}`,
		`ATTENDEE;PARTSTAT=${organizer === ME ? "ACCEPTED" : (o.mine ?? "NEEDS-ACTION")}:mailto:${ME}`,
		...(o.attendees ?? ["bo@example.org"]).map((a) => `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${a}`),
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

async function dav(method: string, name: string, body = "", headers: Record<string, string> = {}) {
	return exports.default.fetch(
		new Request(`https://mail.test${CAL}${name}`, {
			method,
			headers: { authorization: BASIC, "content-type": "text/calendar", ...headers },
			...(body ? { body } : {}),
		}),
	);
}

const stub = () => env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));
const HOLD = { "schedule-send": "hold" };

/** Ends every hold's wait and runs the jobs. */
async function release(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			state.storage.sql.exec("UPDATE itip_hold SET send_at = 0");
			state.storage.sql.exec("UPDATE job SET due_at = 0 WHERE state = 'pending'");
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub());
	}
}

async function sent(uid: string): Promise<{ method: string; recipients: string; ics: string }[]> {
	return runInDurableObject(stub(), async (_i: AccountDO, state) =>
		state.storage.sql
			.exec<{ method: string; recipients: string; ics: string }>(
				"SELECT method, recipients, ics FROM itip_message WHERE direction = 'out' AND uid = ? ORDER BY created_at, rowid",
				uid,
			)
			.toArray(),
	);
}

async function holds(uid: string): Promise<number> {
	return runInDurableObject(
		stub(),
		async (_i: AccountDO, state) =>
			state.storage.sql.exec("SELECT 1 FROM itip_hold WHERE uid = ?", uid).toArray().length,
	);
}

describe("Schedule-Send", () => {
	it("hold sends nothing until the hold ends, then one message for the net change", async () => {
		expect((await dav("PUT", "h1.ics", event("h1", {}))).status).toBe(201);
		await release();
		expect((await sent("h1")).map((m) => m.method)).toEqual(["REQUEST"]);

		// Two held moves: nothing goes out while they wait.
		await dav("PUT", "h1.ics", event("h1", { start: "20261210T180000Z" }), HOLD);
		await dav("PUT", "h1.ics", event("h1", { start: "20261210T190000Z" }), HOLD);
		expect(await sent("h1")).toHaveLength(1);
		expect(await holds("h1")).toBe(1);

		await release();
		const all = await sent("h1");
		expect(all.map((m) => m.method)).toEqual(["REQUEST", "REQUEST"]);
		expect(all[1]?.ics).toContain("DTSTART:20261210T190000Z");
		// Raised once from the event before the hold, not once per write.
		expect(all[1]?.ics).toContain("SEQUENCE:1");
		expect(await holds("h1")).toBe(0);
	});

	it("an undo inside the hold reaches no guest", async () => {
		const first = event("h2", {});
		await dav("PUT", "h2.ics", first);
		await release();
		await dav("PUT", "h2.ics", event("h2", { start: "20261211T170000Z" }), HOLD);
		await dav("PUT", "h2.ics", first, HOLD);
		await release();
		expect((await sent("h2")).map((m) => m.method)).toEqual(["REQUEST"]);
		expect(await holds("h2")).toBe(0);
	});

	it("a held delete that is undone sends nothing, and one that stands cancels", async () => {
		const first = event("h3", {});
		await dav("PUT", "h3.ics", first);
		await release();
		expect((await dav("DELETE", "h3.ics", "", HOLD)).status).toBe(204);
		await dav("PUT", "h3.ics", first, HOLD);
		await release();
		expect((await sent("h3")).map((m) => m.method)).toEqual(["REQUEST"]);

		await dav("DELETE", "h3.ics", "", HOLD);
		expect(await sent("h3")).toHaveLength(1);
		await release();
		expect((await sent("h3")).map((m) => m.method)).toEqual(["REQUEST", "CANCEL"]);
	});

	it("an event created and deleted inside one hold is never announced", async () => {
		await dav("PUT", "h4.ics", event("h4", {}), HOLD);
		await dav("DELETE", "h4.ics", "", HOLD);
		await release();
		expect(await sent("h4")).toHaveLength(0);
	});

	it("a write without the header ends the hold and sends the whole difference at once", async () => {
		await dav("PUT", "h5.ics", event("h5", {}));
		await release();
		await dav(
			"PUT",
			"h5.ics",
			event("h5", { attendees: ["bo@example.org", "cy@example.org"] }),
			HOLD,
		);
		await dav("PUT", "h5.ics", event("h5", { attendees: ["cy@example.org"] }));
		expect(await holds("h5")).toBe(0);
		const all = await sent("h5");
		expect(all.map((m) => [m.method, m.recipients])).toEqual([
			["REQUEST", '["bo@example.org"]'],
			["REQUEST", '["cy@example.org"]'],
			["CANCEL", '["bo@example.org"]'],
		]);
	});

	it("none stores the change and tells nobody, as organizer and as attendee", async () => {
		expect((await dav("PUT", "h6.ics", event("h6", {}), { "schedule-send": "none" })).status).toBe(
			201,
		);
		await dav("DELETE", "h6.ics", "", { "schedule-send": "none" });
		await dav("PUT", "h7.ics", event("h7", { organizer: "org@example.org" }));
		await dav("PUT", "h7.ics", event("h7", { organizer: "org@example.org", mine: "ACCEPTED" }), {
			"schedule-send": "none",
		});
		await dav("DELETE", "h7.ics", "", { "schedule-send": "none" });
		await release();
		expect(await sent("h6")).toHaveLength(0);
		expect(await sent("h7")).toHaveLength(0);
	});

	it("a held answer is sent once, with the last choice", async () => {
		await dav("PUT", "h8.ics", event("h8", { organizer: "org@example.org" }));
		await dav(
			"PUT",
			"h8.ics",
			event("h8", { organizer: "org@example.org", mine: "ACCEPTED" }),
			HOLD,
		);
		await dav(
			"PUT",
			"h8.ics",
			event("h8", { organizer: "org@example.org", mine: "TENTATIVE" }),
			HOLD,
		);
		await release();
		const all = await sent("h8");
		expect(all.map((m) => m.method)).toEqual(["REPLY"]);
		expect(all[0]?.ics).toContain("PARTSTAT=TENTATIVE");
	});

	it("SCHEDULE-FORCE-SEND is not held", async () => {
		await dav("PUT", "h9.ics", event("h9", {}));
		await release();
		const forced = event("h9", {}).replace(
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bo",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION;SCHEDULE-FORCE-SEND=REQUEST:mailto:bo",
		);
		await dav("PUT", "h9.ics", forced, HOLD);
		expect(await holds("h9")).toBe(0);
		expect(await sent("h9")).toHaveLength(2);
	});
});

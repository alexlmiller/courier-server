import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { Store } from "../src/account/store";
import { deleteObject, writeObject } from "../src/jmap/objects";
import {
	guestsLine,
	nextAlert,
	rebuildEventAlerts,
	runEventAlert,
	runEventSnooze,
	startsIn,
} from "../src/push/event";

const BASIC = `Basic ${btoa("alex:test-token")}`;
const CAL = "/dav/calendars/alex/default/";
const ME = new Set(["alex@household.test"]);
const MIN = 60_000;
const HOUR = 60 * MIN;
const stub = () => env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));

const stamp = (ms: number) =>
	new Date(ms)
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}Z$/, "Z");

function event(uid: string, start: number, lines: string[] = []): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20261201T000000Z",
		`DTSTART:${stamp(start)}`,
		"DURATION:PT1H",
		"SUMMARY:Planning",
		...lines,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

const alarm = (trigger: string, action = "DISPLAY") => [
	"BEGIN:VALARM",
	`ACTION:${action}`,
	`TRIGGER${trigger}`,
	"DESCRIPTION:soon",
	"END:VALARM",
];

async function put(name: string, body: string): Promise<number> {
	const res = await exports.default.fetch(
		new Request(`https://mail.test${CAL}${name}`, {
			method: "PUT",
			headers: { authorization: BASIC, "content-type": "text/calendar" },
			body,
		}),
	);
	return res.status;
}

async function row(uid: string) {
	return runInDurableObject(stub(), async (_i: AccountDO, state) =>
		state.storage.sql
			.exec<{ object_id: string; due_at: number; start_at: number | null }>(
				"SELECT a.object_id, a.due_at, a.start_at FROM event_alert a JOIN dav_object o ON o.id = a.object_id WHERE o.uid = ?",
				uid,
			)
			.toArray(),
	);
}

describe("event alert text", () => {
	it("says how soon and who else is coming", () => {
		expect(startsIn(10 * MIN, 0)).toBe("in 10 min");
		expect(startsIn(0, 0)).toBe("now");
		expect(startsIn(2 * HOUR, 0)).toBe("in 2 hr");
		expect(guestsLine([])).toBe("");
		expect(guestsLine(["Lee"])).toBe("with Lee");
		expect(guestsLine(["Lee", "Dana"])).toBe("with Lee and Dana");
		expect(guestsLine(["Lee", "Dana", "Sam", "Ana", "Bo"])).toBe("with Lee, Dana and 3 more");
	});
});

describe("next event alert", () => {
	const now = Date.UTC(2026, 11, 8, 12);

	it("uses the event's alarms, else the default, and takes the earliest one still ahead", () => {
		const start = now + 2 * HOUR;
		expect(nextAlert(event("a", start), ME, 10, now)?.due).toBe(start - 10 * MIN);
		expect(nextAlert(event("a", start), ME, null, now)).toBeNull();
		const two = event("a", start, [...alarm(":-PT30M"), ...alarm(":-PT5M", "AUDIO")]);
		expect(nextAlert(two, ME, 10, now)?.due).toBe(start - 30 * MIN);
		expect(nextAlert(two, ME, 10, start - 30 * MIN)?.due).toBe(start - 5 * MIN);
		expect(nextAlert(two, ME, 10, start - 5 * MIN)).toBeNull();
		// Relative to the end, and an EMAIL alarm is not ours to send.
		const end = event("a", start, [...alarm(";RELATED=END:-PT15M"), ...alarm(":-PT1H", "EMAIL")]);
		expect(nextAlert(end, ME, 10, now)?.due).toBe(start + HOUR - 15 * MIN);
		// An ACTION:NONE sentinel explicitly suppresses the default fallback alert on that event.
		const suppressed = event("a", start, alarm(";VALUE=DATE-TIME:19760401T005545Z", "NONE"));
		expect(nextAlert(suppressed, ME, 2, now)).toBeNull();
	});

	it("skips cancelled, declined and all-day occurrences", () => {
		const start = now + 2 * HOUR;
		expect(nextAlert(event("b", start, ["STATUS:CANCELLED"]), ME, 10, now)).toBeNull();
		const declined = event("b", start, [
			"ORGANIZER:mailto:org@example.org",
			"ATTENDEE;PARTSTAT=DECLINED:mailto:alex@household.test",
		]);
		expect(nextAlert(declined, ME, 10, now)).toBeNull();
		const allDay = event("b", start)
			.replace(/DTSTART:.*/, "DTSTART;VALUE=DATE:20261209")
			.replace("DURATION:PT1H\r\n", "");
		expect(nextAlert(allDay, ME, 10, now)).toBeNull();
	});

	it("walks a series one occurrence at a time", () => {
		const start = now + HOUR;
		const daily = event("c", start, ["RRULE:FREQ=DAILY;COUNT=3"]);
		const first = nextAlert(daily, ME, 10, now);
		expect(first?.due).toBe(start - 10 * MIN);
		const second = nextAlert(daily, ME, 10, first?.due ?? 0);
		expect(second?.start).toBe(start + 24 * HOUR);
		expect(second?.rid).toBe(start + 24 * HOUR);
		const third = nextAlert(daily, ME, 10, second?.due ?? 0);
		expect(nextAlert(daily, ME, 10, third?.due ?? 0)).toBeNull();
	});
});

describe("event alerts over CalDAV", () => {
	it("schedules on write, sends to devices that want it, and moves to the next occurrence", async () => {
		const start = Date.now() + 2 * HOUR;
		expect(await put("ea1.ics", event("ea1", start, ["RRULE:FREQ=DAILY;COUNT=2"]))).toBe(201);
		const [first] = await row("ea1");
		expect(first?.due_at).toBe(Math.floor(start / 1000) * 1000 - 2 * MIN);

		const sent: { url: string; body: Record<string, unknown>; collapse: string | null }[] = [];
		const fetcher = (async (url: string, init: RequestInit) => {
			sent.push({
				url,
				body: JSON.parse(init.body as string),
				collapse: new Headers(init.headers).get("apns-collapse-id"),
			});
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const pkcs8 = btoa(String.fromCharCode(...der));
		const cfg = {
			key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`,
			keyId: "K1",
			teamId: "T1",
		};
		const out = await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			const store = new Store(state.storage, "alex");
			const device = (id: string, token: string, eventAlerts: boolean) =>
				writeObject(
					store,
					"PushDevice",
					{
						id,
						deviceToken: token.repeat(32),
						bundleId: "net.alexmiller.courier",
						environment: "production",
						alertLevel: "codes",
						eventAlerts,
					},
					"c",
				);
			store.tx(() => {
				device("d1", "ab", true);
				device("d2", "cd", false);
			});
			return runEventAlert(
				store,
				cfg,
				ME,
				{ objectId: first?.object_id ?? "", due: first?.due_at ?? 0 },
				first?.due_at ?? 0,
				fetcher,
			);
		});
		expect(out.sent).toBe(1);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url).toContain("ab".repeat(32));
		expect(sent[0]?.body).toMatchObject({
			kind: "event",
			uid: "ea1",
			eventHref: "/dav/calendars/alex/default/ea1.ics",
			deviceId: "d1",
			aps: {
				category: "EVENT_PLAIN",
				"interruption-level": "time-sensitive",
				sound: "calendar.caf",
				"thread-id": "calendar",
				alert: { subtitle: "in 2 min" },
			},
		});
		expect(sent[0]?.body.start).toBeTruthy();
		expect(sent[0]?.body.title).toBeTruthy();
		expect(sent[0]?.collapse).toBeTruthy();
		const [second] = await row("ea1");
		expect(second?.start_at).toBe((first?.start_at ?? 0) + 24 * HOUR);

		// A stale job (the event was rescheduled since) sends nothing.
		const stale = await runInDurableObject(stub(), async (_i: AccountDO, state) =>
			runEventAlert(
				new Store(state.storage, "alex"),
				cfg,
				ME,
				{ objectId: first?.object_id ?? "", due: first?.due_at ?? 0 },
				first?.due_at ?? 0,
				fetcher,
			),
		);
		expect(stale.sent).toBe(0);
		expect(sent).toHaveLength(1);
	});

	it("a muted calendar and a late alert send nothing, and a delete removes the alert", async () => {
		const start = Date.now() + 3 * HOUR;
		await put("ea2.ics", event("ea2", start));
		const [r] = await row("ea2");
		const calls: string[] = [];
		const fetcher = (async (url: string) => {
			calls.push(url);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		const cfg = { key: "unused", keyId: "K1", teamId: "T1" };
		const late = await runInDurableObject(stub(), async (_i: AccountDO, state) =>
			runEventAlert(
				new Store(state.storage, "alex"),
				cfg,
				ME,
				{ objectId: r?.object_id ?? "", due: r?.due_at ?? 0 },
				(r?.due_at ?? 0) + 16 * MIN,
				fetcher,
			),
		);
		expect(late.sent).toBe(0);
		expect(calls).toHaveLength(0);

		await put("ea3.ics", event("ea3", start));
		const [m] = await row("ea3");
		await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{ id: "mute1", key: "server.calendarMuted", value: ["/dav/calendars/alex/default/"] },
					"c",
				),
			);
			await runEventAlert(
				store,
				cfg,
				ME,
				{ objectId: m?.object_id ?? "", due: m?.due_at ?? 0 },
				m?.due_at ?? 0,
				fetcher,
			);
			store.tx(() => deleteObject(store, "Setting", "mute1"));
		});
		expect(calls).toHaveLength(0);

		await put("ea4.ics", event("ea4", start));
		expect(await row("ea4")).toHaveLength(1);
		await exports.default.fetch(
			new Request(`https://mail.test${CAL}ea4.ics`, {
				method: "DELETE",
				headers: { authorization: BASIC },
			}),
		);
		expect(await row("ea4")).toHaveLength(0);
	});
});

describe("snooze", () => {
	it("EventAlert/snooze queues the alert again, and the job skips an occurrence that is over", async () => {
		const start = Math.floor((Date.now() + 30 * MIN) / 1000) * 1000;
		await put("sn1.ics", event("sn1", start));
		const res = await exports.default.fetch(
			new Request("https://mail.test/jmap/api", {
				method: "POST",
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				body: JSON.stringify({
					using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/calendar"],
					methodCalls: [
						[
							"EventAlert/snooze",
							{
								accountId: "alex",
								eventHref: "/dav/calendars/alex/default/sn1.ics",
								start: new Date(start).toISOString().replace(/\.\d{3}Z$/, "Z"),
								minutes: 5,
							},
							"s",
						],
						[
							"EventAlert/snooze",
							{
								accountId: "alex",
								eventHref: "/dav/calendars/alex/default/none.ics",
								start: "2026-12-08T10:00:00Z",
								minutes: 5,
							},
							"missing",
						],
						[
							"EventAlert/snooze",
							{
								accountId: "alex",
								eventHref: "/dav/calendars/alex/default/sn1.ics",
								start: "2026-12-08T10:00:00Z",
								minutes: 500,
							},
							"long",
						],
					],
				}),
			}),
		);
		const out = (
			(await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
		).methodResponses;
		expect(out[0]?.[0]).toBe("EventAlert/snooze");
		expect(typeof out[0]?.[1].at).toBe("string");
		expect(out[1]?.[0]).toBe("error");
		expect(out[2]?.[0]).toBe("error");

		const job = await runInDurableObject(stub(), async (_i: AccountDO, state) =>
			state.storage.sql
				.exec<{ payload: string; due_at: number }>(
					"SELECT payload, due_at FROM job WHERE kind = 'event-alert-snooze' AND state = 'pending'",
				)
				.toArray(),
		);
		expect(job).toHaveLength(1);
		const payload = JSON.parse(job[0]?.payload ?? "{}") as {
			objectId: string;
			start: number;
			rid: null;
		};
		expect(payload.start).toBe(start);

		const calls: string[] = [];
		const fetcher = (async (url: string) => {
			calls.push(url);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = {
			key: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
			keyId: "K2",
			teamId: "T2",
		};
		const results = await runInDurableObject(stub(), async (_i: AccountDO, state) => {
			const store = new Store(state.storage, "alex");
			if (!store.one("SELECT 1 AS x FROM x_object WHERE type = 'PushDevice' AND id = 'sd1'"))
				store.tx(() =>
					writeObject(
						store,
						"PushDevice",
						{
							id: "sd1",
							deviceToken: "ef".repeat(32),
							bundleId: "net.alexmiller.courier",
							environment: "production",
							alertLevel: "all",
							eventAlerts: true,
						},
						"c",
					),
				);
			const live = await runEventSnooze(store, cfg, payload, start + 5 * MIN, fetcher);
			const over = await runEventSnooze(store, cfg, payload, start + 2 * HOUR, fetcher);
			const moved = await runEventSnooze(
				store,
				cfg,
				{ ...payload, start: start + HOUR },
				start,
				fetcher,
			);
			return { live, over, moved };
		});
		expect(results.live.sent).toBeGreaterThan(0);
		expect(results.over.sent).toBe(0);
		expect(results.moved.sent).toBe(0);
	});
});

describe("event alert rebuild", () => {
	it("rebuilds stale 10-minute event alerts on bootstrap when event_alerts_v is behind", async () => {
		const start = Math.floor((Date.now() + 2 * HOUR) / 1000) * 1000;
		expect(await put("stale10.ics", event("stale10", start))).toBe(201);
		const [initial] = await row("stale10");
		const staleDue = start - 10 * MIN;
		const objectId = initial?.object_id ?? "";
		expect(objectId).toBeTruthy();

		const outcome = await runInDurableObject(stub(), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			// Simulate production state from before PR #69: event_alerts_v='1' with an event
			// pre-scheduled at start - 10 min under the old DEFAULT_ALERT_MINUTES = 10.
			sql.exec("UPDATE event_alert SET due_at = ? WHERE object_id = ?", staleDue, objectId);
			sql.exec("DELETE FROM job WHERE kind = 'event-alert-rebuild'");
			sql.exec("UPDATE meta SET value = '1' WHERE key = 'event_alerts_v'");

			(instance as unknown as { bootstrap(): void }).bootstrap();

			const pendingRebuilds = sql
				.exec<{ payload: string }>(
					"SELECT payload FROM job WHERE kind = 'event-alert-rebuild' AND state = 'pending'",
				)
				.toArray()
				.map((j) => JSON.parse(j.payload));
			const version = sql
				.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'event_alerts_v'")
				.one().value;

			// Execute the rebuild job and verify the stale -10 min job becomes a no-op.
			const store = new Store(state.storage, "alex");
			if (pendingRebuilds.length > 0) {
				rebuildEventAlerts(store, ME, "");
			}
			const updated = sql
				.exec<{ due_at: number }>("SELECT due_at FROM event_alert WHERE object_id = ?", objectId)
				.one();
			const staleSend = await runEventAlert(
				store,
				{ key: "unused", keyId: "K1", teamId: "T1" },
				ME,
				{ objectId, due: staleDue },
				staleDue,
			);
			return { pendingRebuilds, version, dueAt: updated.due_at, staleSent: staleSend.sent };
		});

		expect(outcome.pendingRebuilds).toEqual([{ after: "" }]);
		expect(Number(outcome.version)).toBeGreaterThan(1);
		expect(outcome.dueAt).toBe(start - 2 * MIN);
		expect(outcome.staleSent).toBe(0);
	});
});

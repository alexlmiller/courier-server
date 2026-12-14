import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { withoutCopies } from "../src/dav/dedup";
import { copyIcs } from "../src/dav/sync-rules";
import { writeObject } from "../src/jmap/objects";
import { runEventAlert } from "../src/push/event";

const START = Date.UTC(2026, 11, 10, 17);
const COPY_UID = `cs${"a".repeat(40)}`;
const COPY_UID_2 = `cs${"b".repeat(40)}`;

function original(uid: string, start = START, extra: string[] = []): string {
	const stamp = (ms: number) =>
		new Date(ms)
			.toISOString()
			.replace(/[-:]/g, "")
			.replace(/\.\d{3}Z$/, "Z");
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20261201T000000Z",
		`DTSTART:${stamp(start)}`,
		`DTEND:${stamp(start + 3_600_000)}`,
		"SUMMARY:Design review",
		...extra,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function copy(
	uid: string,
	source: string,
	title: string,
	start = START,
	more: object = {},
): string {
	return copyIcs(
		"rule1",
		uid,
		`${source}|`,
		{
			start,
			end: start + 3_600_000,
			allDay: false,
			title,
			description: "",
			location: "",
			url: "",
			free: false,
			isPrivate: false,
			...more,
		},
		null,
		START - 86_400_000,
	);
}

const item = (calendar: string, name: string, ics: string) => ({ calendar, name, ics });

describe("sync rule copies merge into their source", () => {
	it("groups a Busy copy with its source and shows the source, whatever the order", () => {
		const src = item("work", "src.ics", original("w1", START, ["ATTENDEE:mailto:bo@example.org"]));
		const busy = item("personal", "copy.ics", copy(COPY_UID, "w1", "Busy"));
		for (const list of [
			[src, busy],
			[busy, src],
		]) {
			const out = withoutCopies(list);
			expect(out.map((o) => o.name)).toEqual(["src.ics"]);
			expect(out[0]?.calendars).toEqual(["work", "personal"]);
		}
	});

	it("groups two copies of one source on other calendars, and copies at another time stay", () => {
		const out = withoutCopies([
			item("personal", "c1.ics", copy(COPY_UID, "w1", "Busy")),
			item("family", "c2.ics", copy(COPY_UID_2, "w1", "Out")),
			item("family", "later.ics", copy(`cs${"c".repeat(40)}`, "w1", "Busy", START + 3_600_000)),
		]);
		expect(out.map((o) => o.name)).toEqual(["c1.ics", "later.ics"]);
		expect(out[0]?.calendars).toEqual(["personal", "family"]);
	});

	it("keeps the original over a full-details copy, and the event with guests over a bare one", () => {
		const full = item(
			"personal",
			"full.ics",
			copy(COPY_UID, "w1", "Design review", START, { description: "Agenda", location: "Room 4" }),
		);
		const src = item("work", "src.ics", original("w1"));
		expect(withoutCopies([full, src]).map((o) => o.name)).toEqual(["src.ics"]);

		const bare = item("personal", "bare.ics", original("p1"));
		const rich = item(
			"work",
			"rich.ics",
			original("w9", START, ["ATTENDEE:mailto:bo@example.org"]),
		);
		const out = withoutCopies([bare, rich]);
		expect(out.map((o) => o.name)).toEqual(["rich.ics"]);
		expect(out[0]?.calendars).toEqual(["work", "personal"]);
	});

	it("doesn't group a copy with an unrelated event at the same time", () => {
		const out = withoutCopies([
			item("work", "other.ics", original("w2")),
			item("personal", "copy.ics", copy(COPY_UID, "w1", "Busy")),
		]);
		expect(out).toHaveLength(2);
	});

	it("alerts once, from the original, for a meeting and its Busy copy", async () => {
		const object = "sync-copy-alerts";
		const start = Math.floor((Date.now() + 2 * 3_600_000) / 1000) * 1000;
		const stub = namedStub(env, object);
		const req = (method: string, path: string, body = "") =>
			stub.dav({ method, path, headers: { "content-type": "text/calendar" }, body });
		expect((await req("MKCALENDAR", "/dav/calendars/alex/work/")).status).toBe(201);
		// The copy is written first, so it holds the lower object id.
		expect(
			(
				await req(
					"PUT",
					"/dav/calendars/alex/default/copy.ics",
					copy(COPY_UID, "w1", "Busy", start),
				)
			).status,
		).toBe(201);
		expect(
			(await req("PUT", "/dav/calendars/alex/work/w1.ics", original("w1", start))).status,
		).toBe(201);

		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = {
			key: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
			keyId: "K1",
			teamId: "T1",
		};
		const sent: string[] = [];
		const fetcher = (async (_url: string, init: RequestInit) => {
			sent.push((JSON.parse(init.body as string) as { uid: string }).uid);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await runInDurableObject(stub, async (_i: AccountDO, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				writeObject(
					store,
					"PushDevice",
					{
						id: "d1",
						deviceToken: "ab".repeat(32),
						bundleId: "net.alexmiller.courier",
						environment: "production",
						alertLevel: "codes",
						eventAlerts: true,
					},
					"c",
				),
			);
			const rows = state.storage.sql
				.exec<{ object_id: string; due_at: number }>(
					"SELECT object_id, due_at FROM event_alert ORDER BY object_id",
				)
				.toArray();
			expect(rows.length).toBe(2);
			for (const r of rows)
				await runEventAlert(
					store,
					cfg,
					new Set(["alex@household.test"]),
					{ objectId: r.object_id, due: r.due_at },
					r.due_at,
					fetcher,
				);
		});
		expect(sent).toEqual(["w1"]);
	});
});

// Regression tests for the December 2026 review findings. Each block names the finding.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { applyJournal, journalKey, listJournal, shipJournal } from "../src/backup/journal";
import { applyIncoming } from "../src/dav/scheduling";
import { sha256Hex } from "../src/util/ids";

const ME = new Set(["alex@household.test"]);
const BASIC = `Basic ${btoa("alex:test-token")}`;
const META = "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)";

function cal(lines: string[], method?: string): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//t//EN",
		...(method ? [`METHOD:${method}`] : []),
		...lines,
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function vevent(o: {
	uid?: string;
	seq: number;
	dtstamp: string;
	summary?: string;
	org?: string;
	att?: string;
	extra?: string[];
}): string[] {
	return [
		"BEGIN:VEVENT",
		`UID:${o.uid ?? "r-1"}`,
		`DTSTAMP:${o.dtstamp}`,
		"DTSTART:20261210T170000Z",
		"DTEND:20261210T180000Z",
		`SEQUENCE:${o.seq}`,
		`SUMMARY:${o.summary ?? "x"}`,
		`ORGANIZER:mailto:${o.org ?? "org@example.org"}`,
		`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${o.att ?? "alex@household.test"}`,
		...(o.extra ?? []),
		"END:VEVENT",
	];
}

async function dav(method: string, path: string, body = "", headers: Record<string, string> = {}) {
	return exports.default.fetch(
		new Request(`https://mail.test${path}`, {
			method,
			headers: { authorization: BASIC, "content-type": "application/xml", ...headers },
			...(body ? { body } : {}),
		}),
	);
}

describe("journal keeps transactions whole (finding 1)", () => {
	it("never splits a transaction across files, even at the 2,000-row boundary", async () => {
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("journal-split"));
		await runInDurableObject(stub, async (_i, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, "x");
			for (let i = 0; i < 1999; i++) store.run(META, `k${i}`, "v");
			store.tx(() => {
				store.run(META, "a", "1");
				store.run(META, "b", "2");
			});
			// The upload after the first fails, as in the review.
			let puts = 0;
			const bucket = {
				put: (...a: Parameters<R2Bucket["put"]>) => {
					if (++puts > 1) throw new Error("upload failed");
					return env.BLOBS.put(...a);
				},
			} as unknown as R2Bucket;
			store.tx(() => {
				for (let i = 0; i < 3; i++) store.run(META, `t${i}`, "v");
			});
			await shipJournal(state.storage, bucket, "split").catch(() => {});
			const files = await listJournal(env.BLOBS, "split");
			expect(files).toHaveLength(1);
			// 1,999 single writes plus the whole two-write transaction: 2,001 rows in one file.
			expect(files[0]).toMatchObject({ from: 1, to: 2001 });
		});
	});

	it("replays only complete transactions", async () => {
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("journal-replay"));
		const file = async (from: number, to: number, lines: unknown[]) => {
			const bytes = new TextEncoder().encode(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
			await env.BLOBS.put(journalKey("replay", from, to), bytes, {
				customMetadata: { sha256: await sha256Hex(bytes) },
			});
		};
		await file(1, 2, [
			[1, META, ["a", "1"], 1],
			[2, META, ["b", "2"], 0],
		]);
		await runInDurableObject(stub, async (_i, state) => {
			migrate(state.storage);
			const keys = () =>
				state.storage.sql
					.exec<{ key: string }>("SELECT key FROM meta ORDER BY key")
					.toArray()
					.map((r) => r.key);
			const first = await applyJournal(state.storage, env.BLOBS, "replay", 0);
			expect(first.applied).toBe(1);
			expect(keys()).toEqual(["a"]);
			await file(3, 3, [[3, META, ["c", "3"], 1]]);
			const second = await applyJournal(state.storage, env.BLOBS, "replay", first.applied);
			expect(second.applied).toBe(3);
			expect(keys()).toEqual(["a", "b", "c"]);
		});
	});
});

describe("calendar review findings", () => {
	it("orders iTIP revisions by SEQUENCE then DTSTAMP", () => {
		const stored = cal(vevent({ seq: 1, dtstamp: "20261205T120000Z", summary: "Newer" }));
		// An older CANCEL doesn't cancel the newer event.
		const oldCancel = cal(vevent({ seq: 0, dtstamp: "20261201T000000Z" }), "CANCEL");
		expect(applyIncoming(oldCancel, "org@example.org", ME, stored).action).toBe("ignore");
		// A same-SEQUENCE REQUEST with an older DTSTAMP doesn't overwrite newer content.
		const oldRequest = cal(
			vevent({ seq: 1, dtstamp: "20261204T000000Z", summary: "Older" }),
			"REQUEST",
		);
		expect(applyIncoming(oldRequest, "org@example.org", ME, stored).action).toBe("ignore");
		const newer = cal(
			vevent({ seq: 1, dtstamp: "20261206T000000Z", summary: "Newest" }),
			"REQUEST",
		);
		const r = applyIncoming(newer, "org@example.org", ME, stored);
		expect(r.action === "update" && r.data).toContain("SUMMARY:Newest");

		// Attendee replies: an older reply never undoes a newer one, nor answers an old SEQUENCE.
		const mine = cal(
			vevent({
				seq: 2,
				dtstamp: "20261205T000000Z",
				org: "alex@household.test",
				att: "bo@example.org",
			}),
		);
		const reply = (seq: number, dtstamp: string, ps: string) =>
			cal(
				vevent({ seq, dtstamp, org: "alex@household.test", att: "bo@example.org" }).map((l) =>
					l.startsWith("ATTENDEE") ? `ATTENDEE;PARTSTAT=${ps}:mailto:bo@example.org` : l,
				),
				"REPLY",
			);
		expect(
			applyIncoming(reply(1, "20261206T000000Z", "ACCEPTED"), "bo@example.org", ME, mine).action,
		).toBe("ignore");
		expect(
			applyIncoming(reply(2, "20261206T000000Z", "DECLINED"), "bo@example.org", ME, mine, {
				cancels: new Map(),
				replies: new Map([["", { seq: 2, dtstamp: "20261207T000000Z" }]]),
			}).action,
		).toBe("ignore");
	});

	it("doesn't trust SENT-BY and refuses THISANDFUTURE", () => {
		const stored = cal(vevent({ seq: 0, dtstamp: "20261201T000000Z" }));
		const delegated = cal(
			vevent({ seq: 1, dtstamp: "20261205T000000Z" }).map((l) =>
				l.startsWith("ORGANIZER")
					? 'ORGANIZER;SENT-BY="mailto:mallory@example.com":mailto:org@example.org'
					: l,
			),
			"CANCEL",
		);
		expect(applyIncoming(delegated, "mallory@example.com", ME, stored)).toMatchObject({
			action: "ignore",
			detail: "sender is not the organizer",
		});
		const range = cal(
			vevent({
				seq: 1,
				dtstamp: "20261205T000000Z",
				extra: ["RECURRENCE-ID;RANGE=THISANDFUTURE:20261217T170000Z"],
			}),
			"CANCEL",
		);
		expect(applyIncoming(range, "org@example.org", ME, stored).detail).toMatch(/THISANDFUTURE/);
	});

	it("honors Schedule-Reply: F over HTTP", async () => {
		const path = "/dav/calendars/alex/default/no-reply.ics";
		const body = cal(vevent({ uid: "no-reply", seq: 0, dtstamp: "20261201T000000Z" }));
		expect((await dav("PUT", path, body, { "content-type": "text/calendar" })).status).toBe(201);
		const accepted = body.replace("PARTSTAT=NEEDS-ACTION", "PARTSTAT=ACCEPTED");
		await dav("PUT", path, accepted, { "content-type": "text/calendar" });
		expect((await dav("DELETE", path, "", { "schedule-reply": "F" })).status).toBe(204);
		const replies = await runInDurableObject(
			env.ACCOUNT.get(env.ACCOUNT.idFromName("alex")),
			(_i, state) =>
				state.storage.sql
					.exec<{ partstat: string }>(
						"SELECT partstat FROM itip_message WHERE uid = 'no-reply' AND method = 'REPLY' ORDER BY created_at",
					)
					.toArray()
					.map((r) => r.partstat),
		);
		// The ACCEPTED reply from the PUT, and no decline from the DELETE.
		expect(replies).toEqual(["ACCEPTED"]);
	});

	it("reports an expansion past the instance limit instead of dropping instances", async () => {
		const path = "/dav/calendars/alex/default/minutely.ics";
		const body = cal([
			"BEGIN:VEVENT",
			"UID:minutely",
			"DTSTAMP:20260101T000000Z",
			"DTSTART:20260101T000000Z",
			"DURATION:PT30S",
			"RRULE:FREQ=MINUTELY",
			"END:VEVENT",
		]);
		expect((await dav("PUT", path, body, { "content-type": "text/calendar" })).status).toBe(201);
		const report = (start: string, end: string) =>
			dav(
				"REPORT",
				"/dav/calendars/alex/default/",
				`<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data><c:expand start="${start}" end="${end}"/></c:calendar-data></d:prop><d:href>${path}</d:href></c:calendar-multiget>`,
			);
		const early = await report("20260101T000000Z", "20260101T001000Z");
		expect(early.status).toBe(207);
		expect((await early.text()).match(/BEGIN:VEVENT/g)?.length).toBe(10);
		// Past the limit that object fails alone, inside a 207 (security review P1-4).
		const late = await report("20270101T000000Z", "20270101T001000Z");
		expect(late.status).toBe(207);
		expect(await late.text()).toMatch(
			/minutely\.ics<\/d:href><d:status>HTTP\/1\.1 403 Forbidden<\/d:status><d:error><c:max-instances\/>/,
		);
		// A time-range query still finds it (a wider match), rather than silently missing it.
		const q = await dav(
			"REPORT",
			"/dav/calendars/alex/default/",
			'<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20270101T000000Z" end="20270101T001000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>',
		);
		expect(await q.text()).toContain("minutely.ics");
	});
});

describe("Email/query pages in SQL (performance finding)", () => {
	it("pages, collapses threads and counts without reading the whole list", async () => {
		const stub = namedStub(env, "query-paging");
		await runInDurableObject(stub, (instance) => {
			// Touch the store so migrations and default mailboxes exist.
			(instance as unknown as { store: Store }).store;
		});
		await runInDurableObject(stub, (_i, state) => {
			const sql = state.storage.sql;
			for (let i = 0; i < 30; i++) {
				const t = `t${i % 10}`;
				sql.exec("INSERT OR IGNORE INTO thread (id, created_at) VALUES (?, 0)", t);
				sql.exec(
					"INSERT INTO email (id, thread_id, blob_id, received_at, size, parsed, subject, from_addr) VALUES (?, ?, 'b', ?, 1, '{}', '', '')",
					`e${String(i).padStart(2, "0")}`,
					t,
					// Ten emails share each timestamp, so ties are broken by id.
					1000 + Math.floor(i / 10),
				);
			}
		});
		const q = async (args: Record<string, unknown>) => {
			const r = await stub.jmap(
				{
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
					methodCalls: [["Email/query", { accountId: "alex", ...args }, "q"]],
				},
				{ kind: "owner" },
			);
			return (JSON.parse(r.body) as { methodResponses: [string, Record<string, unknown>][] })
				.methodResponses[0]?.[1] as { ids: string[]; total?: number; position: number };
		};
		const all = await q({ calculateTotal: true });
		expect(all.total).toBe(30);
		expect(all.ids.slice(0, 3)).toEqual(["e29", "e28", "e27"]);
		// Pages over a timestamp tie never skip or repeat.
		const pages: string[] = [];
		for (let p = 0; p < 30; p += 7) pages.push(...(await q({ position: p, limit: 7 })).ids);
		expect(pages).toEqual(all.ids);
		const collapsed = await q({ collapseThreads: true, calculateTotal: true, limit: 3 });
		expect(collapsed.total).toBe(10);
		expect(collapsed.ids).toEqual(["e29", "e28", "e27"]);
		const tail = await q({ position: -2, limit: 5 });
		expect(tail).toMatchObject({ position: 28, ids: ["e01", "e00"] });
		const anchored = await q({ anchor: "e10", anchorOffset: -1, limit: 2 });
		expect(anchored.ids).toEqual(["e11", "e10"]);
	});
});

describe("quarantine alarm (performance finding)", () => {
	it("doesn't re-arm for jobs a quarantined object can't run", async () => {
		const stub = namedStub(env, "quarantine-alarm");
		const next = await runInDurableObject(stub, async (instance, state) => {
			(instance as unknown as { store: Store }).store;
			const sql = state.storage.sql;
			sql.exec("INSERT INTO backup_state (key, value) VALUES ('mode', 'quarantine')");
			sql.exec("INSERT INTO job (kind, due_at, payload) VALUES ('send', 0, '{}')");
			await state.storage.deleteAlarm();
			(instance as unknown as { armAlarm(): void }).armAlarm();
			return state.storage.getAlarm();
		});
		expect(next).toBeNull();
		await runDurableObjectAlarm(stub);
	});
});

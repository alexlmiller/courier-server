// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import type { Fetcher } from "../src/dav/feed";
import {
	GOOGLE_TOKEN_URL,
	type GoogleEvent,
	icalToGoogleEvent,
	mergeGoogleEventIntoCal,
	pushExceptions,
	recoverGooglePush,
	runGoogleCalPull,
	runGoogleCalPush,
} from "../src/dav/google-sync";
import { DavHandler } from "../src/dav/handler";
import { parseCal, prop } from "../src/dav/ical";
import { listGoogleSyncs, upsertGoogleSync } from "../src/jmap/google-calendar";

const OAUTH_RAW = JSON.stringify({
	clientId: "cid",
	clientSecret: "csec",
	refreshToken: "rtok",
});

function mockTokenResponse(): Response {
	return new Response(JSON.stringify({ access_token: "tok-123", expires_in: 3600 }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

describe("Google Calendar conversion", () => {
	it("converts timed, all-day, Meet link, attendees, and merges out-of-order overrides", async () => {
		const master: GoogleEvent = {
			id: "m1",
			etag: '"e1"',
			iCalUID: "series-1@google.com",
			status: "confirmed",
			summary: "Weekly Standup",
			description: "Line 1\nLine 2",
			location: "Room A",
			start: { dateTime: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver" },
			end: { dateTime: "2026-12-08T10:30:00-07:00", timeZone: "America/Denver" },
			recurrence: ["RRULE:FREQ=WEEKLY;COUNT=5"],
			hangoutLink: "https://meet.google.com/abc-defg-hij",
			attendees: [
				{ email: "jordan@example.com", displayName: "Jordan", responseStatus: "accepted" },
			],
			reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 15 }] },
		};
		const cancelledOverride: GoogleEvent = {
			id: "m1_20261215T170000Z",
			iCalUID: "series-1@google.com",
			status: "cancelled",
			recurringEventId: "m1",
			originalStartTime: { dateTime: "2026-12-15T10:00:00-07:00", timeZone: "America/Denver" },
		};
		const movedOverride: GoogleEvent = {
			id: "m1_20261222T170000Z",
			iCalUID: "series-1@google.com",
			status: "confirmed",
			summary: "Weekly Standup (Moved)",
			recurringEventId: "m1",
			originalStartTime: { dateTime: "2026-12-22T10:00:00-07:00", timeZone: "America/Denver" },
			start: { dateTime: "2026-12-22T11:00:00-07:00", timeZone: "America/Denver" },
			end: { dateTime: "2026-12-22T11:30:00-07:00", timeZone: "America/Denver" },
		};

		// Simulate cancelled override arriving on an earlier page than the master.
		const step1 = mergeGoogleEventIntoCal(null, cancelledOverride, "America/Denver");
		expect(step1).toBeTruthy();
		const step2 = mergeGoogleEventIntoCal(step1, master, "America/Denver");
		expect(step2).toBeTruthy();
		const step3 = mergeGoogleEventIntoCal(step2, movedOverride, "America/Denver");
		if (!step3) throw new Error("expected merged ICS");

		const calls: string[] = [];
		await pushExceptions(
			step3,
			"https://example.test/events/m1",
			async (url, init) => {
				calls.push(init.method ?? "GET");
				if (init.method === "GET") {
					expect(url).toContain("/instances?originalStart=");
					expect(url).toContain("showDeleted=true");
					return Response.json({ items: [{ ...movedOverride, status: "cancelled", etag: "v3" }] });
				}
				expect(url).toContain("/events/m1_20261222T170000Z?");
				expect(new Headers(init.headers).get("If-Match")).toBe("v3");
				expect(JSON.parse(String(init.body))).toMatchObject({
					summary: "Weekly Standup (Moved)",
					description: null,
					location: null,
					status: "confirmed",
				});
				return Response.json({});
			},
			{},
			() => true,
		);
		expect(calls).toEqual(["GET", "PATCH"]);
		const cal = parseCal(step3);
		const vevents = cal.children.filter((c) => c.name === "VEVENT");
		expect(vevents).toHaveLength(2);
		const mComp = vevents.find((c) => !prop(c, "RECURRENCE-ID"));
		if (!mComp) throw new Error("expected master VEVENT");
		expect(prop(mComp, "SUMMARY")?.value).toBe("Weekly Standup");
		expect(prop(mComp, "URL")?.value).toBe("https://meet.google.com/abc-defg-hij");
		expect(prop(mComp, "EXDATE")?.value).toBe("20261215T100000");
		expect(mComp.children.some((ch) => ch.name === "VALARM")).toBe(true);

		// Round-trip local iCal back to Google JSON for two-way push.
		const back = icalToGoogleEvent(step3);
		if (!back) throw new Error("expected Google event JSON");
		expect(back.summary).toBe("Weekly Standup");
		expect(back.description).toBe("Line 1\nLine 2");
		expect((back.start as { timeZone?: string }).timeZone).toBe("America/Denver");
		expect(back.recurrence).toEqual([
			"RRULE:FREQ=WEEKLY;COUNT=5",
			"EXDATE;TZID=America/Denver:20261215T100000",
		]);
	});
});

describe("Google Calendar paginated import and two-way sync", () => {
	it.each(["read-only", "two-way"] as const)(
		"respects %s mirror ownership and recovers displaced edits",
		async (mode) => {
			const stub = namedStub(env, `mirror-${crypto.randomUUID()}`);
			await stub.jmap({ using: [], methodCalls: [] }, { kind: "owner" });
			await runInDurableObject(stub, async (_instance, state) => {
				migrate(state.storage);
				const store = new Store(state.storage, "alex", "owner"),
					addresses = ["alex@household.test"];
				const mirror = upsertGoogleSync(store, addresses, {
					googleCalendarId: "mirror@example.org",
					calendarSlug: "default",
					name: "Mirror",
					mode,
				});
				const dav = new DavHandler(store, "alex", addresses);
				const id = mirror.collectionId;
				const invitation = [
					"BEGIN:VCALENDAR",
					"VERSION:2.0",
					"METHOD:REQUEST",
					"BEGIN:VEVENT",
					"UID:unique",
					"DTSTAMP:20261201T000000Z",
					"DTSTART:20270301T100000Z",
					"DTEND:20270301T110000Z",
					"SUMMARY:Invitation",
					"SEQUENCE:2",
					"ORGANIZER:mailto:org@example.org",
					"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
					"END:VEVENT",
					"END:VCALENDAR",
				].join("\r\n");
				const event = {
					id: "ev1",
					etag: "e1",
					iCalUID: "unique",
					summary: "Remote",
					organizer: { email: "org@example.org" },
					attendees: [{ email: addresses[0] }],
					start: { date: "2026-12-20" },
					end: { date: "2026-12-21" },
				};
				const fetcher: Fetcher = async (url) =>
					url === GOOGLE_TOKEN_URL
						? mockTokenResponse()
						: Response.json({ items: [event], nextSyncToken: "next" });
				const pull = () =>
					runGoogleCalPull(
						{ store, addresses, oauthRaw: OAUTH_RAW, fetcher, tokenCache: { current: null } },
						{
							collectionId: id,
							gen:
								store.one<{ gen: number }>(
									"SELECT gen FROM google_cal_sync WHERE collection_id=?",
									id,
								)?.gen ?? -1,
						},
					);
				await pull();
				const row = store.one<{ data: string; name: string }>(
					"SELECT name,data FROM dav_object WHERE collection_id=?",
					id,
				);
				if (!row) throw new Error("No mirror event");
				const path = mirror.calendarHref + row.name;
				const update = dav.applyItip(invitation, "org@example.org", null);
				if (mode === "read-only") {
					expect(update.action).toBe("ignore");
					expect(
						dav.handle({
							method: "PUT",
							headers: { "content-type": "text/calendar" },
							path,
							body: row.data,
						}).status,
					).toBe(403);
					for (const target of [path, mirror.calendarHref])
						expect(
							dav.handle({ method: "DELETE", headers: {}, path: target, body: "" }).status,
						).toBe(403);
					const props = dav.handle({
						method: "PROPFIND",
						headers: { depth: "0" },
						path,
						body: '<propfind xmlns="DAV:"><prop><current-user-privilege-set/></prop></propfind>',
					});
					expect(props.body).toContain("<d:read/>");
					expect(props.body).not.toContain("<d:write");
					expect(dav.getObjectDataByUid(id, "unique")).toBe(row.data);
					// Reproduce a historical edit, including the already-consumed Google etag.
					store.tx(() => dav.upsertGoogleObject(id, "unique", row.data.replace("Remote", "Local")));
				} else {
					expect(update.action).not.toBe("ignore");
					const job = store.one<{ id: string }>("SELECT id FROM job WHERE kind='google-cal-push'");
					if (!job) throw new Error("Missing invitation push");
					event.etag = "e2";
					await pull();
					expect(dav.getObjectDataByUid(id, "unique")).toContain("Invitation");
					store.run("UPDATE job SET state='dead' WHERE id=?", job.id);
					store.tx(() => recoverGooglePush(store, job.id, Date.now()));
					expect(
						store.one(
							"SELECT 1 FROM google_cal_sync WHERE collection_id=? AND sync_token IS NULL",
							id,
						),
					).toBeTruthy();
				}
				await pull();
				expect(dav.getObjectDataByUid(id, "unique")).toContain("SUMMARY:Remote");
				expect(
					store.one<{ local_ics: string }>(
						"SELECT local_ics FROM google_cal_conflict WHERE collection_id=?",
						id,
					)?.local_ics,
				).toContain(mode === "read-only" ? "Local" : "Invitation");
				event.etag = "e3";
				event.summary = "Updated";
				await pull();
				expect(dav.getObjectDataByUid(id, "unique")).toContain("SUMMARY:Updated");
			});
		},
	);
	it("imports paginated history with zero iTIP emails, supports two-way push/pull, and suppresses echoes", async () => {
		const stub = namedStub(env, `gcal-sync-${crypto.randomUUID()}`);
		await stub.jmap({ using: [], methodCalls: [] }, { kind: "owner" });

		await runInDurableObject(stub, async (_instance, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, "alex", "owner");
			const addresses = ["alex@household.test"];

			// 1. Link Personal calendar as import-only (renames default collection)
			const personal = upsertGoogleSync(store, addresses, {
				googleCalendarId: "personal@example.org",
				calendarSlug: "default",
				name: "Personal calendar",
				color: "#3a87fe",
				mode: "import-only",
			});
			expect(personal.name).toBe("Personal calendar");
			expect(personal.calendarSlug).toBe("default");

			// Mock 2-page import from Google Calendar
			let pageCalls = 0;
			const importFetcher: Fetcher = async (url) => {
				if (url === GOOGLE_TOKEN_URL) return mockTokenResponse();
				pageCalls++;
				if (pageCalls === 1) {
					return new Response(
						JSON.stringify({
							timeZone: "America/Denver",
							nextPageToken: "p2",
							items: [
								{
									id: "ev1",
									etag: '"e1"',
									iCalUID: "uid-1@google.com",
									status: "confirmed",
									summary: "Old Meeting",
									start: { dateTime: "2020-05-01T10:00:00-06:00", timeZone: "America/Denver" },
									end: { dateTime: "2020-05-01T11:00:00-06:00", timeZone: "America/Denver" },
									attendees: [{ email: "guest@other.test", responseStatus: "accepted" }],
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify({
						timeZone: "America/Denver",
						nextSyncToken: "sync-1",
						items: [
							{
								id: "ev2",
								etag: '"e2"',
								iCalUID: "uid-2@google.com",
								status: "confirmed",
								summary: "All Day Trip",
								start: { date: "2026-12-20" },
								end: { date: "2026-12-22" },
							},
						],
					}),
					{ status: 200 },
				);
			};

			const tokenCache = { current: null };
			const gen1 =
				store.one<{ gen: number }>(
					"SELECT gen FROM google_cal_sync WHERE collection_id = ?",
					personal.collectionId,
				)?.gen ?? 0;
			expect(
				await runGoogleCalPull(
					{ store, oauthRaw: OAUTH_RAW, fetcher: importFetcher, addresses, tokenCache },
					{ collectionId: personal.collectionId, gen: gen1 },
				),
			).toBe(true);

			const gen2 =
				store.one<{ gen: number }>(
					"SELECT gen FROM google_cal_sync WHERE collection_id = ?",
					personal.collectionId,
				)?.gen ?? 0;
			expect(
				await runGoogleCalPull(
					{ store, oauthRaw: OAUTH_RAW, fetcher: importFetcher, addresses, tokenCache },
					{ collectionId: personal.collectionId, gen: gen2 },
				),
			).toBe(true);

			// Zero iTIP messages queued during import!
			const itipCount = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM itip_message")?.n ?? 0;
			expect(itipCount).toBe(0);

			const afterImport = listGoogleSyncs(store).find(
				(s) => s.collectionId === personal.collectionId,
			);
			expect(afterImport?.syncedCount).toBe(2);
			expect(afterImport?.completedAt).toBeTruthy();

			// 2. Link Shared Family as two-way
			const family = upsertGoogleSync(store, addresses, {
				googleCalendarId: "family@example.org",
				calendarSlug: "shared-family",
				name: "Shared Family",
				color: "#fad165",
				mode: "two-way",
			});

			// Push a locally created event in Shared Family via CalDAV PUT
			const dav = new DavHandler(store, "alex", addresses);
			const ics = [
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//test//EN",
				"BEGIN:VEVENT",
				"UID:local-family-1",
				"DTSTAMP:20261208T120000Z",
				"DTSTART;TZID=America/Denver:20261210T180000",
				"DTEND;TZID=America/Denver:20261210T193000",
				"SUMMARY:Family Dinner",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n");
			const putRes = dav.handle({
				method: "PUT",
				path: "/dav/calendars/alex/shared-family/local-family-1.ics",
				headers: { "content-type": "text/calendar" },
				body: ics,
			});
			expect(putRes.status).toBe(201);

			const pushJob = store.one<{ payload: string }>(
				"SELECT payload FROM job WHERE kind = 'google-cal-push' ORDER BY id DESC LIMIT 1",
			);
			if (!pushJob) throw new Error("expected push job");

			const pushedRequests: { method: string; url: string; body: string | undefined }[] = [];
			const twoWayFetcher: Fetcher = async (url, init) => {
				if (url === GOOGLE_TOKEN_URL) return mockTokenResponse();
				pushedRequests.push({
					method: init.method ?? "GET",
					url,
					body: typeof init.body === "string" ? init.body : undefined,
				});
				if (init.method === "POST") {
					return new Response(JSON.stringify({ id: "g-fam-1", etag: '"g-etag-1"' }), {
						status: 200,
					});
				}
				if (init.method === "DELETE") {
					return new Response(null, { status: 204 });
				}
				// Pull returns our own pushed event with identical etag (echo-suppressed!)
				// plus a new event created by Jordan on Google Calendar.
				return new Response(
					JSON.stringify({
						timeZone: "America/Denver",
						nextSyncToken: "fam-sync-1",
						items: [
							{
								id: "g-fam-1",
								etag: '"g-etag-1"',
								iCalUID: "google-generated-uid@google.com",
								status: "confirmed",
								summary: "Family Dinner",
								start: { dateTime: "2026-12-10T18:00:00-07:00", timeZone: "America/Denver" },
								end: { dateTime: "2026-12-10T19:30:00-07:00", timeZone: "America/Denver" },
							},
							{
								id: "g-jordan-1",
								etag: '"j-etag-1"',
								iCalUID: "jordan-1@google.com",
								status: "confirmed",
								summary: "Library visit",
								start: { dateTime: "2026-12-12T09:00:00-07:00", timeZone: "America/Denver" },
								end: { dateTime: "2026-12-12T10:00:00-07:00", timeZone: "America/Denver" },
							},
						],
					}),
					{ status: 200 },
				);
			};

			await runGoogleCalPush(
				{ store, oauthRaw: OAUTH_RAW, fetcher: twoWayFetcher, addresses, tokenCache },
				JSON.parse(pushJob.payload),
			);
			expect(
				pushedRequests.some((r) => r.method === "POST" && r.url.includes("sendUpdates=none")),
			).toBe(true);

			// Pull: g-fam-1 is echo-suppressed (no duplicate!), g-jordan-1 is imported!
			const famGen =
				store.one<{ gen: number }>(
					"SELECT gen FROM google_cal_sync WHERE collection_id = ?",
					family.collectionId,
				)?.gen ?? 0;
			expect(
				await runGoogleCalPull(
					{ store, oauthRaw: OAUTH_RAW, fetcher: twoWayFetcher, addresses, tokenCache },
					{ collectionId: family.collectionId, gen: famGen },
				),
			).toBe(true);

			const famObjects = store.all<{ uid: string }>(
				"SELECT uid FROM dav_object WHERE collection_id = ? ORDER BY uid",
				family.collectionId,
			);
			expect(famObjects.map((o) => o.uid)).toEqual(["jordan-1@google.com", "local-family-1"]);

			// Deleting locally pushes DELETE to Google!
			const delRes = dav.handle({
				method: "DELETE",
				path: "/dav/calendars/alex/shared-family/local-family-1.ics",
				headers: {},
				body: "",
			});
			expect(delRes.status).toBe(204);
			const delJob = store.one<{ payload: string }>(
				"SELECT payload FROM job WHERE kind = 'google-cal-push' ORDER BY id DESC LIMIT 1",
			);
			if (!delJob) throw new Error("expected delete push job");
			await runGoogleCalPush(
				{ store, oauthRaw: OAUTH_RAW, fetcher: twoWayFetcher, addresses, tokenCache },
				JSON.parse(delJob.payload),
			);
			expect(
				pushedRequests.some((r) => r.method === "DELETE" && r.url.includes("/events/g-fam-1")),
			).toBe(true);
		});
	});
	it("invalidates old pushes on relink and reconciles a complete replacement inventory", async () => {
		const stub = namedStub(env, `gcal-sync-${crypto.randomUUID()}`);
		await stub.jmap({ using: [], methodCalls: [] }, { kind: "owner" });

		await runInDurableObject(stub, async (_instance, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, "alex", "owner");
			const addresses = ["alex@household.test"];

			const family = upsertGoogleSync(store, addresses, {
				googleCalendarId: "family@example.org",
				calendarSlug: "shared-family",
				name: "Shared Family",
				color: "#fad165",
				mode: "two-way",
			});

			// Push a locally created event in Shared Family via CalDAV PUT
			const dav = new DavHandler(store, "alex", addresses);
			const ics = [
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//test//EN",
				"BEGIN:VEVENT",
				"UID:local-family-1",
				"DTSTAMP:20261208T120000Z",
				"DTSTART;TZID=America/Denver:20261210T180000",
				"DTEND;TZID=America/Denver:20261210T193000",
				"SUMMARY:Family Dinner",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n");
			const putRes = dav.handle({
				method: "PUT",
				path: "/dav/calendars/alex/shared-family/local-family-1.ics",
				headers: { "content-type": "text/calendar" },
				body: ics,
			});
			expect(putRes.status).toBe(201);

			const pushJob = store.one<{ payload: string }>(
				"SELECT payload FROM job WHERE kind = 'google-cal-push' ORDER BY id DESC LIMIT 1",
			);
			if (!pushJob) throw new Error("expected push job");

			const ids: string[] = [];
			const lost: Fetcher = async (url, init) => {
				if (url === GOOGLE_TOKEN_URL) return mockTokenResponse();
				if (init.method === "POST") {
					ids.push(JSON.parse(String(init.body)).id);
					if (ids.length === 1) throw new Error("lost response");
					return new Response(null, { status: 409 });
				}
				return Response.json({ id: ids[0], etag: "v1" });
			};
			const replay = { store, addresses, oauthRaw: OAUTH_RAW, fetcher: lost };
			await expect(runGoogleCalPush(replay, JSON.parse(pushJob.payload))).rejects.toThrow(
				"lost response",
			);
			await runGoogleCalPush(replay, JSON.parse(pushJob.payload));
			expect(ids).toHaveLength(2);
			expect(ids[0]).toMatch(/^[a-v0-9]{5,}$/);
			expect(ids[0]).toBe(ids[1]);
			const latest = () =>
				JSON.parse(
					store.one<{ payload: string }>(
						"SELECT payload FROM job WHERE kind='google-cal-push' ORDER BY id DESC LIMIT 1",
					)?.payload ?? "{}",
				);
			const path = "/dav/calendars/alex/shared-family/local-family-1.ics";
			const localEdit = () =>
				dav.handle({
					method: "PUT",
					path,
					headers: { "content-type": "text/calendar" },
					body: ics.replace("Family Dinner", "New local time"),
				});
			// Simulate the original reply never having made it to the ledger, followed by another edit.
			store.tx(() =>
				store.run(
					"UPDATE google_cal_item SET staged_seq=last_pushed_seq,google_etag=NULL,last_pushed_seq=NULL WHERE uid='local-family-1'",
				),
			);
			expect(localEdit().status).toBe(204);
			let revised = false;
			await runGoogleCalPush(
				{
					...replay,
					fetcher: async (url, init) => {
						if (init.method !== "PUT") return lost(url, init);
						expect(new Headers(init.headers).get("If-Match")).toBe("v1");
						expect(JSON.parse(String(init.body)).summary).toBe("New local time");
						revised = true;
						return Response.json({ id: ids[0], etag: "v2" });
					},
				},
				latest(),
			);
			expect(revised).toBe(true);
			for (const deleted of [false, true]) {
				expect(
					dav.handle({
						method: deleted ? "DELETE" : "PUT",
						path,
						headers: { "content-type": "text/calendar" },
						body: deleted ? "" : ics,
					}).status,
				).toBe(204);
				const job = latest();
				const conflict: Fetcher = async (url, init) => {
					if (url === GOOGLE_TOKEN_URL) return mockTokenResponse();
					if (init.method === "GET")
						return Response.json({
							id: ids[0],
							etag: deleted ? "v4" : "v3",
							summary: "Their time",
							start: { date: "2026-12-12" },
							end: { date: "2026-12-13" },
						});
					expect(new Headers(init.headers).get("If-Match")).toBe(deleted ? "v3" : "v2");
					return new Response(null, { status: 412 });
				};
				expect(await runGoogleCalPush({ ...replay, fetcher: conflict }, job)).toBe(true);
				expect(dav.getObjectDataByUid(family.collectionId, "local-family-1")).toContain(
					"SUMMARY:Their time",
				);
				expect(
					store.one(
						"SELECT 1 FROM google_cal_item g JOIN dav_object d USING(collection_id,uid) WHERE d.uid='local-family-1' AND d.seq=g.last_pushed_seq AND g.staged_seq IS NULL",
					),
				).toBeTruthy();
				expect(await runGoogleCalPush({ ...replay, fetcher: conflict }, job)).toBe(false);
			}
			const recovered = (await _instance.calendarAdmin()).conflicts;
			expect(recovered).toHaveLength(2);
			const edit = recovered.find((c) => c.edited)?.id ?? "";
			expect(await _instance.calendarConflictData(edit)).toContain("SUMMARY:Family Dinner");
			await _instance.dismissCalendarConflict(edit);
			expect(await _instance.calendarConflictData(edit)).toBeNull();
			const req: string[] = [];
			const fetcher: Fetcher = async (url) => {
				if (url === GOOGLE_TOKEN_URL) return mockTokenResponse();
				req.push(url);
				return Response.json({ id: "g1", etag: "v1" });
			};
			const deps = { store, addresses, oauthRaw: OAUTH_RAW, fetcher };
			upsertGoogleSync(store, addresses, {
				googleCalendarId: "new-shared@example.test",
				calendarSlug: "shared-family",
				name: "New shared",
				mode: "two-way",
			});
			await runGoogleCalPush(deps, JSON.parse(pushJob.payload));
			expect(req).toEqual([]);
			const pull = async (res: Response) => {
				const link = store.one<{ gen: number }>(
					"SELECT gen FROM google_cal_sync WHERE collection_id = ?",
					family.collectionId,
				);
				if (!link) throw new Error("missing calendar link");
				const { gen } = link;
				await runGoogleCalPull(
					{
						...deps,
						fetcher: async (url) => (url === GOOGLE_TOKEN_URL ? mockTokenResponse() : res),
					},
					{ collectionId: family.collectionId, gen },
				);
			};
			await pull(
				Response.json({
					items: [
						{
							id: "g2",
							iCalUID: "gone@example.test",
							summary: "Gone",
							etag: "v2",
							start: { date: "2026-12-12" },
							end: { date: "2026-12-13" },
						},
					],
					nextSyncToken: "t1",
				}),
			);
			expect(dav.getObjectDataByUid(family.collectionId, "gone@example.test")).toContain(
				"SUMMARY:Gone",
			);
			await pull(new Response(null, { status: 410 }));
			await pull(Response.json({ items: [], nextPageToken: "more" }));
			expect(dav.getObjectDataByUid(family.collectionId, "gone@example.test")).toBeTruthy();
			await pull(Response.json({ items: [], nextSyncToken: "t2" }));
			expect(dav.getObjectDataByUid(family.collectionId, "gone@example.test")).toBeNull();
			expect(dav.getObjectDataByUid(family.collectionId, "local-family-1")).toBeTruthy();
			expect(
				store.one<{ sync_token: string }>(
					"SELECT sync_token FROM google_cal_sync WHERE collection_id=?",
					family.collectionId,
				)?.sync_token,
			).toBe("t2");
		});
	});
});

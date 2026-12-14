// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { finishConnect, startConnect } from "../src/admin/google";
import type { Fetcher } from "../src/dav/feed";
import {
	type GoogleEvent,
	googleEventToVEvent,
	icalToGoogleEvent,
	noteAccount,
	pushExceptions,
	runGoogleCalPull,
	runGoogleCalPush,
} from "../src/dav/google-sync";
import { DavHandler } from "../src/dav/handler";
import { writeCal } from "../src/dav/ical";
import {
	applyRule,
	COPY_UID,
	copyIcs,
	DEFAULT_SETTINGS,
	decide,
	type Occ,
	type RuleRow,
	type RuleSettings,
	readOccurrences,
	readSettings,
} from "../src/dav/sync-rules";
import {
	createRules,
	destroyRule,
	listAccounts,
	listRules,
	listSyncCalendars,
	previewRule,
	removeAccount,
	saveAccount,
	syncRuleMethods,
	updateRule,
} from "../src/jmap/calendar-sync";
import { triggerGoogleResync, upsertGoogleSync } from "../src/jmap/google-calendar";
import { accessHeaders } from "./helpers";

const ME = ["alex@household.test"];
const MINE = new Set(ME);
const NOW = Date.UTC(2026, 11, 8, 12);
const HOUR = 3_600_000;

function event(uid: string, start: string, end: string, extra: string[] = []): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		"DTSTAMP:20261201T000000Z",
		`DTSTART:${start}`,
		`DTEND:${end}`,
		...extra,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function occ(over: Partial<Occ> = {}): Occ {
	return {
		key: "u1|",
		uid: "u1",
		start: Date.UTC(2026, 11, 9, 17),
		end: Date.UTC(2026, 11, 9, 18),
		allDay: false,
		title: "Dentist",
		description: "Bring forms",
		location: "12 Main St",
		url: "",
		free: false,
		cancelled: false,
		isPrivate: false,
		reply: "no-guests",
		isCopy: false,
		eventType: "",
		...over,
	};
}

const set = (over: Partial<RuleSettings> = {}): RuleSettings => ({ ...DEFAULT_SETTINGS, ...over });
const never = () => false;

describe("sync rule decisions", () => {
	it("shows a copy as the rule says and never shows a private event's details", () => {
		expect(decide(occ(), set(), never)).toMatchObject({
			title: "Busy",
			description: "",
			location: "",
		});
		expect(decide(occ(), set({ showAs: "label", label: "Personal" }), never)).toMatchObject({
			title: "Personal",
			location: "",
		});
		expect(decide(occ(), set({ showAs: "private" }), never)).toMatchObject({
			title: "Dentist",
			location: "12 Main St",
			isPrivate: true,
		});
		expect(decide(occ(), set({ showAs: "full" }), never)).toMatchObject({
			title: "Dentist",
			isPrivate: false,
		});
		expect(decide(occ({ isPrivate: true }), set({ showAs: "full" }), never)).toMatchObject({
			title: "Busy",
			description: "",
		});
	});

	it.each(["busy", "label", "private", "full"] as const)(
		"masks a private source even in %s mode",
		(showAs) => {
			expect(
				decide(
					occ({ isPrivate: true, url: "https://example.test/meeting" }),
					set({ showAs, label: "Personal" }),
					never,
				),
			).toMatchObject({
				title: "Busy",
				description: "",
				location: "",
				url: "",
				isPrivate: false,
			});
		},
	);

	it("skips what holds no time", () => {
		expect(decide(occ({ isCopy: true }), set(), never)).toBe("copy");
		expect(decide(occ({ cancelled: true }), set(), never)).toBe("cancelled");
		expect(decide(occ({ reply: "declined" }), set(), never)).toBe("declined");
		expect(decide(occ({ free: true }), set(), never)).toBe("free");
		expect(decide(occ({ eventType: "workingLocation" }), set(), never)).toBe("type");
		expect(decide(occ({ title: "Gym #nosync" }), set(), never)).toBe("nosync");
		expect(decide(occ(), set(), (uid) => uid === "u1")).toBe("on-destination");
		expect(decide(occ({ allDay: true }), set({ allDay: "skip" }), never)).toBe("all-day");
		expect(decide(occ({ allDay: true, free: true }), set({ allDay: "busy" }), never)).toBe(
			"all-day",
		);
		expect(decide(occ({ allDay: true }), set({ allDay: "busy" }), never)).toMatchObject({
			allDay: true,
		});
	});

	it("treats an unanswered invitation as the rule says", () => {
		expect(decide(occ({ reply: "none" }), set(), never)).toMatchObject({ free: false });
		expect(decide(occ({ reply: "none" }), set({ noReply: "free" }), never)).toMatchObject({
			free: true,
		});
		expect(decide(occ({ reply: "none" }), set({ noReply: "skip" }), never)).toBe("no-reply");
		expect(decide(occ({ reply: "tentative" }), set({ noReply: "skip" }), never)).toMatchObject({
			free: false,
		});
	});

	it("reads set hours in their own time zone", () => {
		const hours = { days: [1, 2, 3, 4, 5], from: 9 * 60, to: 17 * 60, timeZone: "America/Denver" };
		// Wednesday 10:00 in Denver is 17:00 UTC.
		expect(decide(occ(), set({ hours }), never)).toMatchObject({ title: "Busy" });
		// Wednesday 18:00 in Denver is Thursday 01:00 UTC.
		expect(decide(occ({ start: Date.UTC(2026, 11, 10, 1) }), set({ hours }), never)).toBe("hours");
		// Saturday.
		expect(decide(occ({ start: Date.UTC(2026, 11, 12, 17) }), set({ hours }), never)).toBe("hours");
	});

	it("checks settings", () => {
		expect(() => readSettings({ showAs: "label" })).toThrow(/label/);
		expect(() => readSettings({ color: "12" })).toThrow(/color/);
		expect(() => readSettings({ weeks: 5 })).toThrow(/weeks/);
		expect(() =>
			readSettings({ hours: { days: [1], from: 600, to: 500, timeZone: "UTC" } }),
		).toThrow(/hours/);
		expect(() =>
			readSettings({ hours: { days: [1], from: 0, to: 60, timeZone: "Mars/Olympus" } }),
		).toThrow(/hours/);
		expect(readSettings({ color: "7", weeks: 4 })).toMatchObject({
			color: "7",
			weeks: 4,
			showAs: "busy",
		});
	});
});

describe("the sync mark", () => {
	it("survives the trip to Google and back", () => {
		const uid = `cs${"ab".repeat(20)}`;
		const copy = decide(occ(), set({ showAs: "private", color: "7" }), never);
		if (typeof copy === "string") throw new Error(copy);
		const ics = copyIcs("sr1", uid, "u1|", copy, "7", NOW);
		const g = icalToGoogleEvent(ics) as Record<string, unknown>;
		expect(g.extendedProperties).toEqual({ private: { courierRule: "sr1", courierOcc: "u1|" } });
		expect(g.visibility).toBe("private");
		expect(g.colorId).toBe("7");
		expect(g.attendees).toBeUndefined();
		expect(g.reminders).toEqual({ useDefault: false, overrides: [] });
		// Google assigns its own iCalUID; the mark and the event id say what it is.
		const back = googleEventToVEvent({
			...(g as unknown as GoogleEvent),
			id: "gid1",
			iCalUID: "gid1@google.com",
		});
		if (!back) throw new Error("no event");
		const text = writeCal({ name: "VCALENDAR", props: [], children: [back] });
		expect(readOccurrences(text, MINE)[0]).toMatchObject({ isCopy: true, isPrivate: true });
		expect(COPY_UID.test(uid)).toBe(true);
	});
});

async function inStore<T>(fn: (store: Store, dav: DavHandler) => T | Promise<T>): Promise<T> {
	const stub = namedStub(env, `cal-sync-${crypto.randomUUID()}`);
	await stub.jmap({ using: [], methodCalls: [] }, { kind: "owner" });
	return runInDurableObject(stub, async (_instance, state) => {
		migrate(state.storage);
		const store = new Store(state.storage, "alex", "owner");
		return fn(store, new DavHandler(store, "alex", ME));
	});
}

function calendar(dav: DavHandler, slug: string): string {
	const col = dav.ensureGoogleCollection(slug, slug, null);
	if (!col) throw new Error("no calendar");
	return col.id;
}

const rule = (store: Store, id: string) =>
	store.one<RuleRow>("SELECT * FROM cal_sync_rule WHERE id = ?", id) as RuleRow;

function run(store: Store, dav: DavHandler, id: string, now = NOW) {
	return store.tx(() => applyRule(store, dav, rule(store, id), MINE, now));
}

function occurrences(dav: DavHandler, calendarId: string): Occ[] {
	return dav
		.collectionEvents(calendarId, NOW - 30 * 24 * HOUR, NOW + 200 * 24 * HOUR)
		.flatMap((o) => readOccurrences(o.ics, MINE))
		.sort((a, b) => a.start - b.start);
}

describe("applying a sync rule", () => {
	it("redacts a previously detailed copy even when the source title stays Busy", async () => {
		await inStore((store, dav) => {
			const source = calendar(dav, "work");
			const dest = calendar(dav, "home");
			const edit = (extra: string[]) =>
				store.tx(() =>
					dav.upsertGoogleObject(
						source,
						"private",
						event("private", "20261209T170000Z", "20261209T180000Z", ["SUMMARY:Busy", ...extra]),
						NOW,
					),
				);
			const details = ["DESCRIPTION:Initial", "URL:https://example.test/private"];
			edit(details);
			const [r] = createRules(store, { sourceId: source, destId: dest, showAs: "full" }, NOW);
			if (!r) throw new Error("Missing rule");
			expect(run(store, dav, r.id)).toMatchObject({ added: 1 });
			const uid = occurrences(dav, dest)[0]?.uid;
			if (!uid) throw new Error("Missing copy");
			for (const change of [{ color: "3" }, { showAs: "private" }]) {
				updateRule(store, r.id, change, false, NOW);
				expect(run(store, dav, r.id)).toMatchObject({ updated: 1 });
			}
			expect(occurrences(dav, dest)[0]).toMatchObject({
				uid,
				isPrivate: true,
				description: "Initial",
				color: "3",
			});
			edit(["DESCRIPTION:Changed", "URL:https://example.test/private"]);
			expect(run(store, dav, r.id)).toMatchObject({ updated: 1 });
			edit(["DESCRIPTION:Changed", "URL:https://example.test/changed"]);
			expect(run(store, dav, r.id)).toMatchObject({ updated: 1 });
			edit([...details, "CLASS:CONFIDENTIAL"]);
			expect(run(store, dav, r.id)).toMatchObject({ updated: 1 });
			expect(occurrences(dav, dest)[0]).toMatchObject({
				uid,
				title: "Busy",
				isPrivate: false,
				description: "",
				url: "",
				location: "",
			});
			expect(dav.getObjectDataByUid(dest, uid)).not.toMatch(/DESCRIPTION:|URL:|LOCATION:/);
			expect(run(store, dav, r.id)).toMatchObject({ updated: 0 });
		});
	});
	it("copies each occurrence once, follows moves, and removes what is gone", async () => {
		await inStore((store, dav) => {
			const work = calendar(dav, "work");
			const home = calendar(dav, "home");
			store.tx(() => {
				dav.upsertGoogleObject(
					work,
					"standup",
					event("standup", "20261209T170000Z", "20261209T173000Z", [
						"SUMMARY:Standup",
						"RRULE:FREQ=DAILY;COUNT=3",
						"ORGANIZER:mailto:boss@example.com",
						"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alex@household.test",
						"ATTENDEE;PARTSTAT=ACCEPTED:mailto:dana@example.com",
					]),
					NOW,
				);
				dav.upsertGoogleObject(
					work,
					"lunch",
					event("lunch", "20261210T190000Z", "20261210T200000Z", [
						"SUMMARY:Lunch",
						"TRANSP:TRANSPARENT",
					]),
					NOW,
				);
			});
			const [r] = createRules(store, { sourceId: work, destId: home }, NOW);
			if (!r) throw new Error("no rule");
			expect(run(store, dav, r.id)).toMatchObject({ added: 3, updated: 0, removed: 0 });
			const copies = occurrences(dav, home);
			expect(copies.map((c) => c.title)).toEqual(["Busy", "Busy", "Busy"]);
			expect(copies.every((c) => c.isCopy && c.reply === "no-guests" && COPY_UID.test(c.uid))).toBe(
				true,
			);
			expect(copies.map((c) => c.start)).toEqual([9, 10, 11].map((d) => Date.UTC(2026, 11, d, 17)));
			// Nothing to do the second time.
			expect(run(store, dav, r.id)).toMatchObject({
				added: 0,
				updated: 0,
				removed: 0,
				dismissed: 0,
			});

			// One occurrence moves: its copy moves and keeps its identity.
			const before = copies[1]?.uid;
			store.tx(() =>
				dav.upsertGoogleObject(
					work,
					"standup",
					[
						"BEGIN:VCALENDAR",
						"VERSION:2.0",
						"PRODID:-//test//EN",
						"BEGIN:VEVENT",
						"UID:standup",
						"DTSTAMP:20261201T000000Z",
						"DTSTART:20261209T170000Z",
						"DTEND:20261209T173000Z",
						"SUMMARY:Standup",
						"RRULE:FREQ=DAILY;COUNT=3",
						"END:VEVENT",
						"BEGIN:VEVENT",
						"UID:standup",
						"DTSTAMP:20261201T000000Z",
						"RECURRENCE-ID:20261210T170000Z",
						"DTSTART:20261210T210000Z",
						"DTEND:20261210T213000Z",
						"SUMMARY:Standup",
						"END:VEVENT",
						"END:VCALENDAR",
						"",
					].join("\r\n"),
					NOW,
				),
			);
			expect(run(store, dav, r.id)).toMatchObject({ added: 0, updated: 1, removed: 0 });
			const moved = occurrences(dav, home).find((c) => c.start === Date.UTC(2026, 11, 10, 21));
			expect(moved?.uid).toBe(before);

			// The source goes: so do its copies.
			store.tx(() => dav.deleteGoogleObject(work, "standup"));
			expect(run(store, dav, r.id)).toMatchObject({ removed: 3 });
			expect(occurrences(dav, home)).toHaveLength(0);
			expect(listRules(store)[0]).toMatchObject({
				copies: 0,
				sourceName: "work",
				destName: "home",
			});
		});
	});

	it("never copies a copy when two calendars sync both ways", async () => {
		await inStore((store, dav) => {
			const a = calendar(dav, "a");
			const b = calendar(dav, "b");
			store.tx(() => {
				dav.upsertGoogleObject(
					a,
					"a1",
					event("a1", "20261209T170000Z", "20261209T180000Z", ["SUMMARY:A one"]),
					NOW,
				);
				dav.upsertGoogleObject(
					b,
					"b1",
					event("b1", "20261210T170000Z", "20261210T180000Z", ["SUMMARY:B one"]),
					NOW,
				);
				// The same meeting on both calendars holds its time on each already.
				for (const c of [a, b])
					dav.upsertGoogleObject(
						c,
						"both",
						event("both", "20261211T170000Z", "20261211T180000Z", ["SUMMARY:Both"]),
						NOW,
					);
			});
			const rules = createRules(store, { sourceId: a, destId: b, bothWays: true }, NOW);
			expect(rules).toHaveLength(2);
			for (let round = 0; round < 4; round++)
				for (const r of rules) run(store, dav, r.id, NOW + round * 1000);
			expect(occurrences(dav, a).map((o) => [o.title, o.isCopy])).toEqual([
				["A one", false],
				["Busy", true],
				["Both", false],
			]);
			expect(occurrences(dav, b).map((o) => [o.title, o.isCopy])).toEqual([
				["Busy", true],
				["B one", false],
				["Both", false],
			]);
			expect(store.one<{ n: number }>("SELECT COUNT(*) AS n FROM cal_sync_copy")?.n).toBe(2);
		});
	});

	it("leaves a copy deleted by hand alone until its source moves, and restores one edited by hand", async () => {
		await inStore((store, dav) => {
			const work = calendar(dav, "work");
			const home = calendar(dav, "home");
			const put = (start: string, end: string) =>
				store.tx(() =>
					dav.upsertGoogleObject(work, "m1", event("m1", start, end, ["SUMMARY:Review"]), NOW),
				);
			put("20261209T170000Z", "20261209T180000Z");
			const [r] = createRules(store, { sourceId: work, destId: home }, NOW);
			if (!r) throw new Error("no rule");
			run(store, dav, r.id);
			const first = occurrences(dav, home)[0] as Occ;

			// Edited by hand on the destination: written again.
			store.tx(() =>
				dav.upsertGoogleObject(
					home,
					first.uid,
					event(first.uid, "20261209T190000Z", "20261209T200000Z", [
						"SUMMARY:Busy",
						"X-COURIER-SYNC-RULE:x",
					]),
					NOW,
				),
			);
			expect(run(store, dav, r.id)).toMatchObject({ updated: 1 });
			expect(occurrences(dav, home)[0]?.start).toBe(Date.UTC(2026, 11, 9, 17));

			// Deleted by hand: stays away.
			store.tx(() => dav.deleteGoogleObject(home, first.uid));
			expect(run(store, dav, r.id)).toMatchObject({ dismissed: 1, added: 0 });
			expect(run(store, dav, r.id)).toMatchObject({ dismissed: 0, added: 0 });
			expect(occurrences(dav, home)).toHaveLength(0);

			// The source moves: a fresh copy under a new id.
			put("20261209T200000Z", "20261209T210000Z");
			expect(run(store, dav, r.id)).toMatchObject({ added: 1 });
			const again = occurrences(dav, home)[0] as Occ;
			expect(again.start).toBe(Date.UTC(2026, 11, 9, 20));
			expect(again.uid).not.toBe(first.uid);
		});
	});

	it("queues a rule when either calendar changes, and not for its own writes", async () => {
		await inStore((store, dav) => {
			const work = calendar(dav, "work");
			const home = calendar(dav, "home");
			const [r] = createRules(store, { sourceId: work, destId: home }, NOW);
			if (!r) throw new Error("no rule");
			const due = () => rule(store, r.id).apply_due;
			const jobs = () =>
				store.one<{ n: number }>("SELECT COUNT(*) AS n FROM job WHERE kind = 'cal-sync-apply'")?.n;
			expect(jobs()).toBe(1);
			expect(store.one("SELECT 1 FROM job WHERE kind = 'cal-sync-check'")).toBeTruthy();
			store.run("UPDATE cal_sync_rule SET apply_due = NULL");
			store.tx(() =>
				dav.upsertGoogleObject(
					work,
					"m1",
					event("m1", "20261209T170000Z", "20261209T180000Z"),
					NOW,
				),
			);
			expect(due()).toBe(NOW + 3000);
			store.tx(() =>
				dav.upsertGoogleObject(
					work,
					"m2",
					event("m2", "20261210T170000Z", "20261210T180000Z"),
					NOW,
				),
			);
			expect(jobs()).toBe(2);
			store.run("UPDATE cal_sync_rule SET apply_due = NULL");
			expect(run(store, dav, r.id)).toMatchObject({ added: 2 });
			expect(due()).toBeNull();
			// A paused rule isn't queued.
			expect(updateRule(store, r.id, { state: "paused" }, true, NOW)?.state).toBe("paused");
			store.tx(() =>
				dav.upsertGoogleObject(
					work,
					"m3",
					event("m3", "20261211T170000Z", "20261211T180000Z"),
					NOW,
				),
			);
			expect(due()).toBeNull();
		});
	});
});

describe("CalendarSyncRule methods", () => {
	it("previews, refuses bad pairs, limits agents, and removes copies with the rule", async () => {
		await inStore((store, dav) => {
			const work = calendar(dav, "work");
			const home = calendar(dav, "home");
			store.tx(() => {
				dav.upsertGoogleObject(
					work,
					"m1",
					event("m1", "20261209T170000Z", "20261209T180000Z", ["SUMMARY:Review"]),
					NOW,
				);
				dav.upsertGoogleObject(
					work,
					"m2",
					event("m2", "20261210T170000Z", "20261210T180000Z", [
						"SUMMARY:Focus",
						"TRANSP:TRANSPARENT",
					]),
					NOW,
				);
			});
			const preview = previewRule(
				store,
				ME,
				{ sourceId: work, destId: home, showAs: "private" },
				NOW,
			);
			expect(preview).toMatchObject({ total: 1, skippedTotal: 1 });
			expect(preview.copies[0]).toMatchObject({ title: "Review", sourceTitle: "Review" });
			expect(preview.skipped[0]).toMatchObject({ title: "Focus", reason: "free" });
			expect(occurrences(dav, home)).toHaveLength(0);

			expect(() => createRules(store, { sourceId: work, destId: work }, NOW)).toThrow(
				/same calendar/,
			);
			expect(() => createRules(store, { sourceId: work, destId: "nope" }, NOW)).toThrow(/destId/);
			const [r] = createRules(store, { sourceId: work, destId: home }, NOW);
			if (!r) throw new Error("no rule");
			expect(() => createRules(store, { sourceId: work, destId: home }, NOW)).toThrow(
				/already exists/,
			);

			const agent = { store: store.as("agent:abc"), allowedSenders: ME };
			expect(() =>
				syncRuleMethods.set(agent, { create: { a: { sourceId: home, destId: work } } }),
			).toThrow(/agents/);
			expect(() => syncRuleMethods.set(agent, { update: { [r.id]: { showAs: "full" } } })).toThrow(
				/agents/,
			);
			expect(() => syncRuleMethods.set(agent, { destroy: [r.id] })).toThrow(/agents/);
			const paused = syncRuleMethods.set(agent, { update: { [r.id]: { state: "paused" } } }) as {
				updated: Record<string, { state: string }>;
			};
			expect(paused.updated[r.id]?.state).toBe("paused");
			updateRule(store, r.id, { state: "on", showAs: "label", label: "Work" }, false, NOW);
			expect(listRules(store)[0]).toMatchObject({
				state: "on",
				showAs: "label",
				label: "Work",
				pending: true,
			});

			run(store, dav, r.id);
			expect(occurrences(dav, home).map((o) => o.title)).toEqual(["Work"]);
			expect(destroyRule(store, ME, r.id, false, NOW)).toEqual({ removed: 1 });
			expect(occurrences(dav, home)).toHaveLength(0);
			expect(listRules(store)).toHaveLength(0);
		});
	});
});

describe("Google calendar identity and local time", () => {
	it("keeps two connected primary calendars separate and pushes in each calendar's zone", () =>
		inStore(async (store, dav) => {
			for (const [name, timeZone, offset] of [
				["one", "Europe/London", "+00:00"],
				["two", "Asia/Kathmandu", "+05:45"],
			] as const) {
				const email = `${name}@example.test`;
				const accountId = saveAccount(store, email, "fake", NOW);
				store.tx(() =>
					store.run("UPDATE cal_account SET google_can_write=1 WHERE id=?", accountId),
				);
				const config = { accountId, googleCalendarId: "primary", mode: "two-way" as const };
				const mirror = upsertGoogleSync(store, ME, config);
				expect(mirror.googleCalendarId).toBe("primary");
				expect(() => upsertGoogleSync(store, ME, { ...config, calendarSlug: "duplicate" })).toThrow(
					/already linked/,
				);
				expect(() =>
					upsertGoogleSync(store, ME, {
						...config,
						calendarSlug: "explicit",
						googleCalendarId: email,
					}),
				).toThrow(/already linked/);
				const pushed: unknown[] = [];
				const fetcher: Fetcher = async (url, init) => {
					if (url.includes("oauth2")) return Response.json({ access_token: "t", expires_in: 3600 });
					expect(url).toContain("/calendars/primary/events?");
					if (init.method === "POST") {
						const body = JSON.parse(String(init.body));
						pushed.push(body);
						return Response.json({ id: body.id, etag: "rev1" });
					}
					return Response.json({ timeZone, items: [], nextSyncToken: "n" });
				};
				const deps = {
					store,
					fetcher,
					addresses: ME,
					oauthRaw: undefined,
					oauthFor: async (id: string) => {
						expect(id).toBe(accountId);
						return { clientId: "c", clientSecret: "s", refreshToken: "r" };
					},
				};
				const latest = (kind: string) =>
					JSON.parse(
						store.one<{ payload: string }>(
							"SELECT payload FROM job WHERE kind=? ORDER BY id DESC LIMIT 1",
							kind,
						)?.payload ?? "{}",
					);
				await runGoogleCalPull(deps, latest("google-cal-pull"), NOW);
				expect(
					dav.handle({
						method: "PUT",
						path: `${mirror.calendarHref}event.ics`,
						headers: { "content-type": "text/calendar" },
						body: event(name, "20261209T100000", "20261209T110000"),
					}).status,
				).toBe(201);
				await runGoogleCalPush(deps, latest("google-cal-push"), NOW);
				expect(pushed).toMatchObject([
					{
						start: { dateTime: `2026-12-09T10:00:00${offset}`, timeZone },
						end: { dateTime: `2026-12-09T11:00:00${offset}`, timeZone },
					},
				]);
			}
			expect(listSyncCalendars(store).filter((c) => c.googleCalendarId === "primary")).toHaveLength(
				2,
			);
		}));

	it("holds a missing-token write across alarms and only resumes the same mirror", async () => {
		const stub = namedStub(env, `cal-hold-${crypto.randomUUID()}`);
		await stub.jmap({ using: [], methodCalls: [] }, { kind: "owner" });
		await runInDurableObject(stub, async (instance, state) => {
			const store = new Store(state.storage, "alex", "owner");
			const dav = new DavHandler(store, "alex", ME);
			const email = "reconnect@example.test";
			const accountId = saveAccount(store, email, "sealed", NOW);
			store.tx(() => {
				store.run("DELETE FROM cal_account_token WHERE account_id=?", accountId);
				store.run("UPDATE cal_account SET google_can_write=1 WHERE id=?", accountId);
			});
			const config = {
				accountId,
				googleCalendarId: "primary",
				mode: "two-way" as const,
				calendarSlug: "held",
			};
			const mirror = upsertGoogleSync(store, ME, config);
			store.run("DELETE FROM job");
			expect(
				dav.handle({
					method: "PUT",
					path: `${mirror.calendarHref}event.ics`,
					headers: { "content-type": "text/calendar" },
					body: event("held", "20261209T090000Z", "20261209T100000Z"),
				}).status,
			).toBe(201);
			const job = () =>
				store.one<{ payload: string; state: string; attempts: number }>(
					"SELECT payload,state,attempts FROM job WHERE kind='google-cal-push'",
				);
			const payload = JSON.parse(job()?.payload ?? "{}");
			store.run("UPDATE job SET due_at=0 WHERE kind='google-cal-push'");
			await instance.alarm();
			expect(job()).toMatchObject({ state: "pending", attempts: 0 });
			expect(listAccounts(store)[0]).toMatchObject({
				state: "reconnect",
				lastError: "missing-oauth-secret",
			});
			const attempts = store.one("SELECT last_attempt_at FROM google_cal_sync");
			await instance.alarm();
			expect(store.one("SELECT last_attempt_at FROM google_cal_sync")).toEqual(attempts);
			expect(JSON.parse(job()?.payload ?? "{}")).toEqual(payload);
			expect(saveAccount(store, email, "new", NOW)).toBe(accountId);
			triggerGoogleResync(store, mirror.collectionId);
			const calls: string[] = [];
			const fetcher: Fetcher = async (url, init) => {
				if (url.includes("oauth2")) return Response.json({ access_token: "t", expires_in: 3600 });
				calls.push(init.method ?? "GET");
				return Response.json({ id: "event", etag: "first" });
			};
			const deps = {
				store,
				addresses: ME,
				fetcher,
				oauthRaw: undefined,
				oauthFor: async (id: string) => {
					expect(id).toBe(accountId);
					return { clientId: "c", clientSecret: "s", refreshToken: "r" };
				},
			};
			await runGoogleCalPush(deps, payload, NOW);
			expect(calls).toEqual(["POST"]);
			expect(store.one("SELECT last_pushed_seq FROM google_cal_item")).toMatchObject({
				last_pushed_seq: payload.seq,
			});
			const other = saveAccount(store, "other@example.test", "fake", NOW);
			store.tx(() => store.run("UPDATE cal_account SET google_can_write=1 WHERE id=?", other));
			upsertGoogleSync(store, ME, { ...config, accountId: other });
			await runGoogleCalPush(deps, payload, NOW);
			expect(calls).toEqual(["POST"]);
		});
	});

	it("never guesses an offset for an unknown zone or a nonexistent wall time", () => {
		const floating = event("id", "20261209T090000", "20261209T100000");
		expect(() => icalToGoogleEvent(floating)).toThrow("google-calendar-time-zone-missing");
		expect(() => icalToGoogleEvent(floating, "Invalid/Zone")).toThrow(
			"google-calendar-invalid-local-time",
		);
		expect(() =>
			icalToGoogleEvent(event("gap", "20260329T013000", "20260329T023000"), "Europe/London"),
		).toThrow("google-calendar-invalid-local-time");
		expect(
			icalToGoogleEvent(event("id", "20261209T090000Z", "20261209T100000Z"), "Europe/London"),
		).toMatchObject({ start: { timeZone: "UTC", dateTime: "2026-12-09T09:00:00Z" } });
	});

	it("uses the calendar zone for both the original occurrence and its new time", async () => {
		const ics = event("id", "20260709T100000", "20260709T110000", [
			"RECURRENCE-ID:20260709T090000",
		]);
		const calls: string[] = [];
		await pushExceptions(
			ics,
			"https://example.test/events/master",
			async (url, init) => {
				calls.push(init.method ?? "GET");
				if (init.method === "GET") {
					expect(new URL(url).searchParams.get("originalStart")).toBe("2026-07-09T09:00:00+01:00");
					return Response.json({
						items: [
							{ id: "occ", etag: "e", originalStartTime: { dateTime: "2026-07-09T08:00:00Z" } },
						],
					});
				}
				expect(JSON.parse(String(init.body))).toMatchObject({
					start: { dateTime: "2026-07-09T10:00:00+01:00", timeZone: "Europe/London" },
				});
				return Response.json({});
			},
			{},
			() => true,
			"Europe/London",
		);
		expect(calls).toEqual(["GET", "PATCH"]);
	});
});

describe("copies on a Google calendar", () => {
	it("inserts a copy under its own id, survives a lost answer, and recognizes it on the way back", async () => {
		await inStore(async (store, dav) => {
			const work = calendar(dav, "work");
			const g = upsertGoogleSync(store, ME, {
				googleCalendarId: "alex@example.com",
				mode: "two-way",
				calendarSlug: "google",
			});
			store.run("DELETE FROM job");
			store.tx(() =>
				dav.upsertGoogleObject(
					work,
					"m1",
					event("m1", "20261209T170000Z", "20261209T180000Z", ["SUMMARY:Review"]),
					NOW,
				),
			);
			const [r] = createRules(store, { sourceId: work, destId: g.collectionId }, NOW);
			if (!r) throw new Error("no rule");
			run(store, dav, r.id);
			const copy = occurrences(dav, g.collectionId)[0] as Occ;
			const job = store.one<{ payload: string }>(
				"SELECT payload FROM job WHERE kind = 'google-cal-push'",
			);
			if (!job) throw new Error("no push queued");

			const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
			const fetcher: Fetcher = async (url, init) => {
				if (url.includes("oauth2")) return Response.json({ access_token: "t", expires_in: 3600 });
				calls.push({
					method: init.method ?? "GET",
					url,
					body: JSON.parse(String(init.body ?? "{}")),
				});
				// The first insert reached Google but its answer was lost: the retry finds the id taken.
				if (init.method === "POST") return new Response("{}", { status: 409 });
				return Response.json({ id: copy.uid, etag: '"e1"' });
			};
			const deps = {
				store,
				oauthRaw: JSON.stringify({ clientId: "c", clientSecret: "s", refreshToken: "r" }),
				fetcher,
				addresses: ME,
			};
			await runGoogleCalPush(deps, JSON.parse(job.payload), NOW);
			expect(calls.map((c) => c.method)).toEqual(["POST", "GET", "PUT"]);
			expect(calls[0]?.body).toMatchObject({
				id: copy.uid,
				summary: "Busy",
				extendedProperties: { private: { courierRule: r.id } },
			});
			expect(calls[2]?.url).toContain(`/events/${copy.uid}?`);
			expect(
				store.one<{ google_event_id: string }>(
					"SELECT google_event_id FROM google_cal_item WHERE uid = ?",
					copy.uid,
				)?.google_event_id,
			).toBe(copy.uid);

			// Google reports the copy back, changed by hand there, under an iCalUID of its own.
			store.run("DELETE FROM google_cal_item");
			const row = store.one<{ gen: number }>(
				"SELECT gen FROM google_cal_sync WHERE collection_id = ?",
				g.collectionId,
			);
			const pull: Fetcher = async (url) => {
				if (url.includes("oauth2")) return Response.json({ access_token: "t", expires_in: 3600 });
				return Response.json({
					items: [
						{
							id: copy.uid,
							etag: '"e2"',
							iCalUID: `${copy.uid}@google.com`,
							status: "confirmed",
							summary: "Busy (edited)",
							start: { dateTime: "2026-12-09T19:00:00Z" },
							end: { dateTime: "2026-12-09T20:00:00Z" },
							extendedProperties: { private: { courierRule: r.id, courierOcc: "m1|" } },
						},
					],
					nextSyncToken: "s1",
				});
			};
			await runGoogleCalPull(
				{ ...deps, fetcher: pull },
				{ collectionId: g.collectionId, gen: row?.gen ?? 0 },
				NOW,
			);
			const seen = occurrences(dav, g.collectionId);
			expect(seen).toHaveLength(1);
			expect(seen[0]).toMatchObject({ uid: copy.uid, isCopy: true, title: "Busy (edited)" });
			// The rule puts it back as the source has it.
			expect(run(store, dav, r.id)).toMatchObject({ updated: 1, added: 0 });
			expect(occurrences(dav, g.collectionId)[0]).toMatchObject({
				title: "Busy",
				start: Date.UTC(2026, 11, 9, 17),
			});
		});
	});

	it("refuses a view-only mirror as a destination", async () => {
		await inStore((store, dav) => {
			const work = calendar(dav, "work");
			const g = upsertGoogleSync(store, ME, {
				googleCalendarId: "team@example.com",
				mode: "read-only",
				calendarSlug: "team",
			});
			expect(() => createRules(store, { sourceId: work, destId: g.collectionId }, NOW)).toThrow(
				/view only/,
			);
			expect(createRules(store, { sourceId: g.collectionId, destId: work }, NOW)).toHaveLength(1);
		});
	});
});

describe("the admin page and Google accounts", () => {
	const fetch = (path: string, init?: RequestInit) =>
		exports.default.fetch(new Request(`https://mail.test${path}`, init));
	const admin = async () => ({ ...(await accessHeaders()), origin: "https://mail.test" });
	const post = async (path: string, body: unknown) =>
		fetch(path, {
			method: "POST",
			headers: { ...(await admin()), "content-type": "application/json" },
			body: JSON.stringify(body),
		});

	it("serves the page with a strict policy and reports secrets without their values", async () => {
		const page = await fetch("/admin/", { headers: await admin() });
		expect(page.headers.get("content-security-policy")).toContain("style-src 'self'");
		expect(
			(await fetch("/admin/app.css", { headers: await admin() })).headers.get("content-type"),
		).toContain("text/css");
		const state = (await (await fetch("/admin/api/state", { headers: await admin() })).json()) as {
			secrets: { name: string; set: boolean }[];
		};
		expect(state.secrets.find((s) => s.name === "JMAP_TOKEN")).toEqual({
			name: "JMAP_TOKEN",
			use: "Owner sign-in",
			set: true,
		});
		expect(JSON.stringify(state)).not.toContain("test-token");
	});

	it("runs only calendar methods through the admin JMAP route", async () => {
		expect(
			(await post("/admin/api/jmap", { methodCalls: [["Email/query", {}, "0"]] })).status,
		).toBe(403);
		expect((await post("/admin/api/jmap", { methodCalls: [] })).status).toBe(400);
		const res = await post("/admin/api/jmap", { methodCalls: [["CalendarSyncRule/get", {}, "0"]] });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { methodResponses: [string, { list: unknown[] }, string][] };
		expect(body.methodResponses[0]?.[0]).toBe("CalendarSyncRule/get");
		const cal = (await (await fetch("/admin/api/calendar", { headers: await admin() })).json()) as {
			calendars: unknown[];
			connectEnabled: boolean;
		};
		expect(Array.isArray(cal.calendars)).toBe(true);
	});

	it("creates a server calendar from the admin page, with a slug of its own", async () => {
		expect((await post("/admin/api/calendars", { name: "  " })).status).toBe(400);
		const list = async () =>
			(
				(await (await fetch("/admin/api/calendar", { headers: await admin() })).json()) as {
					calendars: {
						id: string;
						slug: string;
						name: string;
						kind: string;
						color: string | null;
						writable: boolean;
					}[];
				}
			).calendars;
		const first = await post("/admin/api/calendars", { name: "Trips", color: "#3f51b5" });
		expect(first.status).toBe(201);
		const { id } = (await first.json()) as { id: string };
		const second = await post("/admin/api/calendars", { name: "Trips", color: "red" });
		expect(second.status).toBe(201);
		const cals = await list();
		expect(cals.find((c) => c.id === id)).toMatchObject({
			slug: "trips",
			name: "Trips",
			kind: "server",
			color: "#3f51b5",
			writable: true,
		});
		expect(cals.find((c) => c.slug === "trips-2")).toMatchObject({ name: "Trips", color: null });
	});

	it("connects an account only for the browser that started, and seals its token", async () => {
		const cfg = {
			PUBLIC_ORIGIN: "https://mail.test",
			ACCOUNT_ID: "personal",
			GOOGLE_OAUTH_CLIENT: JSON.stringify({ clientId: "cid", clientSecret: "sec" }),
			GOOGLE_TOKEN_KEY: "k".repeat(32),
		};
		expect(
			(
				await startConnect(
					{ PUBLIC_ORIGIN: "https://mail.test", ACCOUNT_ID: "personal" },
					undefined,
					"owner",
				)
			).location,
		).toContain("not-configured");
		const start = await startConnect(cfg, "alex@example.com", "owner");
		const url = new URL(start.location);
		expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(url.searchParams.get("redirect_uri")).toBe("https://mail.test/admin/google/callback");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(start.cookie).toMatch(/HttpOnly; Secure; SameSite=Lax$/);
		const state = url.searchParams.get("state") as string;
		const jar = (start.cookie as string).split(";")[0] as string;

		const idToken = `x.${btoa(JSON.stringify({ email: "Alex@Example.com", email_verified: true }))}.y`;
		const sent: string[] = [];
		const google =
			(answer: Record<string, unknown>): Fetcher =>
			async (_url, init) => {
				sent.push(String(init.body));
				return Response.json(answer);
			};
		const good = {
			refresh_token: "rt-1",
			scope: url.searchParams.get("scope") as string,
			id_token: idToken,
		};
		const saved: [string, string][] = [];
		const save = async (email: string, token: string) => {
			saved.push([email, token]);
		};
		const finish = (q: Record<string, string>, cookie: string | undefined, answer = good) =>
			finishConnect(cfg, q, cookie, google(answer), save, "owner");

		expect((await finish({ code: "c", state }, undefined)).location).toContain("gerror=state");
		expect((await finish({ code: "c", state: "other" }, jar)).location).toContain("gerror=state");
		expect((await finish({ error: "access_denied", state }, jar)).location).toContain(
			"gerror=denied",
		);
		expect(
			(await finish({ code: "c", state }, jar, { ...good, refresh_token: "" })).location,
		).toContain("no-refresh-token");
		expect(
			(await finish({ code: "c", state }, jar, { ...good, scope: "openid" })).location,
		).toContain("scope");
		expect(saved).toEqual([]);
		const done = await finish({ code: "c", state }, jar);
		expect(done.location).toContain("gerror=identity");
		expect(done.cookie).toContain("Max-Age=0");
		expect(saved).toEqual([]);
		expect(sent.at(-1)).toContain("code_verifier=");

		await inStore((store) => {
			const id = saveAccount(store, "Alex@Example.com", "v1.sealed.value", NOW);
			expect(saveAccount(store, "alex@example.com", "v1.sealed.again", NOW)).toBe(id);
			expect(listAccounts(store)).toMatchObject([
				{ id, email: "alex@example.com", state: "ok", calendars: 0 },
			]);
			const g = upsertGoogleSync(store, ME, {
				googleCalendarId: "alex@example.com",
				mode: "read-only",
				accountId: id,
				calendarSlug: "g",
			});
			expect(g.accountId).toBe(id);
			expect(() =>
				upsertGoogleSync(store, ME, {
					googleCalendarId: "alex@example.com",
					mode: "read-only",
					calendarSlug: "g2",
				}),
			).toThrow(/already linked/);
			expect(removeAccount(store, id)).toBe("inUse");
			noteAccount(store, id, "oauth-http-400", NOW);
			expect(listAccounts(store)[0]?.state).toBe("reconnect");
			noteAccount(store, id, null, NOW);
			expect(listAccounts(store)[0]?.state).toBe("ok");
		});
	});
});

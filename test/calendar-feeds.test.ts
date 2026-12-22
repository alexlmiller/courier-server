import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	backoffMinutes,
	type Fetcher,
	feedUrl,
	fetchFeed,
	MAX_FEED_BYTES,
	sameEvent,
	sealUrl,
	splitFeed,
	unsealUrl,
} from "../src/dav/feed";
import { runFeed } from "../src/jmap/feeds";
import { writeObject } from "../src/jmap/objects";
import { runEventAlert } from "../src/push/event";

type Responses = [string, Record<string, unknown>, string][];
const USING = ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/calendar"];
const KEY = "test-feed-key";
const DOMAIN = "household.test";
const FEED = "https://calendar.example.org/family/basic.ics";

async function jmap(
	object: string,
	methodCalls: unknown[],
	actor: Parameters<AccountDO["jmap"]>[1] = { kind: "owner" },
): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, actor);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Record<string, unknown> {
	const hit = r.find(([name, , c]) => c === id && name !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

function vevent(uid: string, title: string, extra: string[] = []): string[] {
	return [
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`DTSTAMP:${new Date()
			.toISOString()
			.replace(/[-:]/g, "")
			.replace(/\.\d{3}Z$/, "Z")}`,
		"DTSTART:20270112T170000Z",
		"DTEND:20270112T180000Z",
		`SUMMARY:${title}`,
		...extra,
		"END:VEVENT",
	];
}

const feedText = (...events: string[][]) =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//pub//EN",
		...events.flat(),
		"END:VCALENDAR",
		"",
	].join("\r\n");

const serve =
	(body: string, headers: Record<string, string> = {}): Fetcher =>
	async () =>
		new Response(body, { headers: { "content-type": "text/calendar", ...headers } });

describe("feed helpers", () => {
	it("accepts only public https names", () => {
		expect(feedUrl("webcal://calendar.example.org/a.ics", DOMAIN)?.toString()).toBe(
			"https://calendar.example.org/a.ics",
		);
		for (const bad of [
			"http://calendar.example.org/a.ics",
			"https://calendar.example.org:8443/a.ics",
			"https://user:pw@calendar.example.org/a.ics",
			"https://127.0.0.1/a.ics",
			"https://2130706433/a.ics",
			"https://0x7f.0.0.1/a.ics",
			"https://[::1]/a.ics",
			"https://localhost/a.ics",
			"https://printer.local/a.ics",
			"https://db.internal/a.ics",
			"https://mail.household.test/a.ics",
			"https://household.test/a.ics",
			"https://x.workers.dev/a.ics",
			"ftp://calendar.example.org/a.ics",
			"not a url",
		])
			expect(feedUrl(bad, DOMAIN), bad).toBeNull();
	});

	it("seals and unseals, and refuses another key", async () => {
		const sealed = await sealUrl(KEY, FEED);
		expect(sealed).not.toContain("example");
		expect(await unsealUrl(KEY, sealed)).toBe(FEED);
		expect(await unsealUrl("other", sealed)).toBeNull();
		expect(await unsealUrl(undefined, sealed)).toBeNull();
	});

	it("splits by UID, drops alarms, and ignores stamps when comparing", () => {
		const text = feedText(
			vevent("a", "One", ["BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "END:VALARM"]),
			vevent("b", "Two", ["RRULE:FREQ=WEEKLY"]),
			[...vevent("b", "Two moved"), "RECURRENCE-ID:20270119T170000Z"].sort((x) =>
				x === "END:VEVENT" ? 1 : 0,
			),
		);
		const split = splitFeed(text);
		if (typeof split === "string") throw new Error(split);
		expect(split.map((s) => s.uid)).toEqual(["a", "b"]);
		expect(split[0]?.data).not.toContain("VALARM");
		expect(split[1]?.data.match(/BEGIN:VEVENT/g)?.length).toBe(2);
		expect(splitFeed("hello")).toBe("unreadable");
		expect(
			splitFeed(`BEGIN:VCALENDAR\r\n${"BEGIN:X\r\nEND:X\r\n".repeat(20_001)}END:VCALENDAR\r\n`),
		).toBe("too-many-events");
		const a = split[0]?.data as string;
		expect(sameEvent(a, a.replace(/DTSTAMP:.*/, "DTSTAMP:20200101T000000Z"))).toBe(true);
		expect(sameEvent(a, a.replace("SUMMARY:One", "SUMMARY:Uno"))).toBe(false);
		expect(backoffMinutes(15, 0)).toBe(30);
		expect(backoffMinutes(15, 30)).toBe(60);
		expect(backoffMinutes(15, 1440)).toBe(1440);
	});

	it("follows checked redirects by hand and stops at the caps", async () => {
		const seen: string[] = [];
		const hops: Fetcher = async (url, init) => {
			seen.push(url);
			expect(init.redirect).toBe("manual");
			if (url.endsWith("/start.ics"))
				return new Response(null, { status: 302, headers: { location: "/moved.ics" } });
			return new Response("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", { headers: { etag: '"x"' } });
		};
		const none = { etag: null, lastModified: null };
		const ok = await fetchFeed("https://calendar.example.org/start.ics", DOMAIN, none, hops);
		expect(ok.kind).toBe("ok");
		// Validators from a redirect target aren't kept.
		expect(ok.kind === "ok" && ok.etag).toBeNull();
		expect(seen).toEqual([
			"https://calendar.example.org/start.ics",
			"https://calendar.example.org/moved.ics",
		]);

		const inward: Fetcher = async () =>
			new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } });
		expect(await fetchFeed(FEED, DOMAIN, none, inward)).toEqual({
			kind: "error",
			error: "blocked-address",
		});
		const loop: Fetcher = async (url) =>
			new Response(null, { status: 301, headers: { location: `${url}x` } });
		expect(await fetchFeed(FEED, DOMAIN, none, loop)).toEqual({
			kind: "error",
			error: "too-many-redirects",
		});
		expect(await fetchFeed(FEED, DOMAIN, none, serve("x".repeat(MAX_FEED_BYTES + 1)))).toEqual({
			kind: "error",
			error: "too-large",
		});
		expect(
			await fetchFeed(FEED, DOMAIN, none, async () => new Response("", { status: 404 })),
		).toEqual({ kind: "error", error: "http-404" });
		const conditional: Fetcher = async (_u, init) => {
			expect((init.headers as Record<string, string>)["if-none-match"]).toBe('"v1"');
			return new Response(null, { status: 304 });
		};
		expect(
			await fetchFeed(FEED, DOMAIN, { etag: '"v1"', lastModified: null }, conditional),
		).toEqual({ kind: "not-modified" });
	});
});

describe("CalendarFeed", () => {
	const run = (object: string, feedId: string, fetcher: Fetcher, secret: string = KEY) =>
		runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) => {
			const store = new Store(state.storage, "alex");
			const gen = state.storage.sql
				.exec<{ gen: number }>("SELECT gen FROM feed_fetch WHERE feed_id = ?", feedId)
				.one().gen;
			return runFeed({ store, secret, domain: DOMAIN, fetcher }, { feedId, gen });
		});
	const feedOf = async (object: string, id: string) =>
		(
			pick(await jmap(object, [["CalendarFeed/get", { accountId: "alex", ids: [id] }, "g"]]), "g")
				.list as Record<string, unknown>[]
		)[0];
	const names = (object: string) =>
		runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) =>
			state.storage.sql
				.exec<{ uid: string; data: string }>(
					"SELECT o.uid, o.data FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.feed_id IS NOT NULL ORDER BY o.uid",
				)
				.toArray(),
		);

	it("matches retries by creation ID without duplicating the calendar or exposing the URL", async () => {
		const object = "feed-replay";
		const creationId = "new-12345678-1234-1234-1234-123456789abc";
		const create = { f: { url: FEED, name: "Family", creationId } };
		const add = async () =>
			pick(await jmap(object, [["CalendarFeed/set", { accountId: "alex", create }, "s"]]), "s");
		const first = await add();
		const id = (first.created as Record<string, { id: string }>).f?.id;
		expect(id).toBeTruthy();
		expect((await add()).notCreated).toMatchObject({ f: { type: "alreadyExists" } });
		const got = pick(await jmap(object, [["CalendarFeed/get", { accountId: "alex" }, "g"]]), "g");
		expect(got.list).toEqual([expect.objectContaining({ id, creationId, url: null })]);
	});

	it("allows multiple unkeyed feeds and rejects malformed or noncanonical keys", async () => {
		const feed = { url: FEED, name: "Calendar" };
		const create = {
			a: feed,
			b: feed,
			c: { ...feed, creationId: null },
			d: { ...feed, creationId: null },
			invalid: { ...feed, creationId: "bad" },
			uppercase: { ...feed, creationId: "new-12345678-1234-1234-1234-123456789ABC" },
		};
		const set = pick(
			await jmap("feed-optional-key", [["CalendarFeed/set", { accountId: "alex", create }, "s"]]),
			"s",
		);
		expect(Object.keys(set.created as Record<string, unknown>).sort()).toEqual([
			"a",
			"b",
			"c",
			"d",
		]);
		const bad = { type: "invalidProperties", properties: ["creationId"] };
		expect(set.notCreated).toMatchObject({ invalid: bad, uppercase: bad });
	});

	it("stores the URL sealed, fills a read-only calendar and follows the feed", async () => {
		const object = "feed-flow";
		const made = await jmap(object, [
			[
				"CalendarFeed/set",
				{
					accountId: "alex",
					create: {
						f: { url: FEED.replace("https:", "webcal:"), name: "Family", color: "#3366FF" },
						local: { url: "https://localhost/x.ics", name: "Bad" },
						fast: { url: FEED, name: "Fast", intervalMinutes: 5 },
					},
				},
				"s",
			],
		]);
		const set = pick(made, "s");
		const f = (set.created as Record<string, Record<string, unknown>>).f;
		expect(f).toMatchObject({
			url: null,
			urlHost: "calendar.example.org",
			intervalMinutes: 15,
			alerts: false,
			eventCount: 0,
		});
		expect(set.notCreated).toMatchObject({
			local: { type: "invalidProperties", properties: ["url"] },
			fast: { type: "invalidProperties", properties: ["intervalMinutes"] },
		});
		const id = f?.id as string;
		const href = f?.calendarHref as string;

		// Nothing stored names the address.
		await runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) => {
			const sql = state.storage.sql;
			const row = sql.exec<{ sealed_url: string }>("SELECT sealed_url FROM feed_fetch").one();
			expect(await unsealUrl(KEY, row.sealed_url)).toBe(FEED);
			for (const t of ["x_object", "feed_fetch", "job", "changes"])
				expect(JSON.stringify(sql.exec(`SELECT * FROM ${t}`).toArray())).not.toContain("basic.ics");
			expect(
				sql.exec("SELECT 1 FROM job WHERE kind = 'feed' AND state = 'pending'").toArray().length,
			).toBe(1);
		});

		expect(
			await run(
				object,
				id,
				serve(feedText(vevent("a", "One"), vevent("b", "Two")), { etag: '"1"' }),
			),
		).toBe(true);
		expect((await names(object)).map((o) => o.uid)).toEqual(["a", "b"]);
		expect(await feedOf(object, id)).toMatchObject({ eventCount: 2, lastError: null, url: null });

		// The same events with new stamps: nothing is written.
		const state = pick(
			await jmap(object, [["CalendarFeed/get", { accountId: "alex", ids: [] }, "g"]]),
			"g",
		).state;
		expect(await run(object, id, serve(feedText(vevent("b", "Two"), vevent("a", "One"))))).toBe(
			false,
		);
		expect(
			pick(await jmap(object, [["CalendarFeed/get", { accountId: "alex", ids: [] }, "g"]]), "g")
				.state,
		).toBe(state);

		// One changed, one gone, one new.
		expect(await run(object, id, serve(feedText(vevent("a", "Uno"), vevent("c", "Three"))))).toBe(
			true,
		);
		const now = await names(object);
		expect(now.map((o) => o.uid)).toEqual(["a", "c"]);
		expect(now[0]?.data).toContain("SUMMARY:Uno");

		// The calendar is there for CalDAV, and refuses content writes.
		const direct = await namedStub(env, object).dav({
			method: "PUT",
			path: `${href}new.ics`,
			headers: { "content-type": "text/calendar" },
			body: feedText(vevent("z", "Mine")),
		});
		expect(direct.status).toBe(403);
		const gone = await namedStub(env, object).dav({
			method: "DELETE",
			path: href,
			headers: {},
			body: "",
		});
		expect(gone.status).toBe(403);
		const props = await namedStub(env, object).dav({
			method: "PROPFIND",
			path: href,
			headers: { depth: "0" },
			body: '<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-privilege-set/></d:prop></d:propfind>',
		});
		expect(props.body).toContain("<d:read/>");
		expect(props.body).not.toContain("write-content");

		// Failures keep the events and back off; a restore without the key says so.
		expect(await run(object, id, async () => new Response("", { status: 500 }))).toBe(true);
		const failing = await feedOf(object, id);
		expect(failing).toMatchObject({ lastError: "http-500", eventCount: 2 });
		expect(failing?.failingSince).toBeTruthy();
		expect((await names(object)).length).toBe(2);
		await runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) => {
			const row = state.storage.sql
				.exec<{ wait_minutes: number }>("SELECT wait_minutes FROM feed_fetch")
				.one();
			expect(row.wait_minutes).toBe(30);
		});
		await run(object, id, serve(feedText()), "");
		expect((await feedOf(object, id))?.lastError).toBe("sealed");
		await run(object, id, serve("<html>sign in</html>"));
		expect((await feedOf(object, id))?.lastError).toBe("unreadable");
		expect((await names(object)).length).toBe(2);

		// Agents read feeds and can't change them.
		const agent = {
			kind: "agent",
			clientId: "c1",
			clientName: "Test agent",
			tool: "jmap",
			grantId: "g-c1",
		} as const;
		const asAgent = await jmap(
			object,
			[
				["CalendarFeed/get", { accountId: "alex", ids: [id] }, "g"],
				[
					"CalendarFeed/set",
					{
						accountId: "alex",
						create: { n: { url: FEED, name: "Agent" } },
						update: { [id]: { alerts: true } },
						destroy: [id],
					},
					"s",
				],
			],
			agent,
		);
		expect((pick(asAgent, "g").list as unknown[]).length).toBe(1);
		const refused = pick(asAgent, "s");
		expect(refused.notCreated).toMatchObject({ n: { type: "forbidden" } });
		expect(refused.notUpdated).toMatchObject({ [id]: { type: "forbidden" } });
		expect(refused.notDestroyed).toMatchObject({ [id]: { type: "forbidden" } });

		// Destroy removes the calendar and its events.
		const end = await jmap(object, [
			["CalendarFeed/set", { accountId: "alex", destroy: [id] }, "d"],
		]);
		expect(pick(end, "d").destroyed).toEqual([id]);
		expect((await names(object)).length).toBe(0);
		await runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) => {
			expect(state.storage.sql.exec("SELECT 1 FROM feed_fetch").toArray().length).toBe(0);
			expect(
				state.storage.sql.exec("SELECT 1 FROM dav_collection WHERE feed_id IS NOT NULL").toArray()
					.length,
			).toBe(0);
		});
	});
	it("alerts once for a meeting that is on a feed and on the owner's calendar", async () => {
		const object = "feed-alerts";
		const start = Math.floor((Date.now() + 2 * 3_600_000) / 1000) * 1000;
		const stamp = (ms: number) =>
			new Date(ms)
				.toISOString()
				.replace(/[-:]/g, "")
				.replace(/\.\d{3}Z$/, "Z");
		const meeting = (uid: string) =>
			feedText([
				"BEGIN:VEVENT",
				`UID:${uid}`,
				"DTSTAMP:20261201T000000Z",
				`DTSTART:${stamp(start)}`,
				`DTEND:${stamp(start + 3_600_000)}`,
				"SUMMARY:School play",
				"END:VEVENT",
			]);
		const made = await jmap(object, [
			[
				"CalendarFeed/set",
				{ accountId: "alex", create: { f: { url: FEED, name: "Family", alerts: true } } },
				"s",
			],
		]);
		const id = (pick(made, "s").created as Record<string, { id: string }>).f?.id as string;
		await run(object, id, serve(meeting("from-feed")));
		const put = await namedStub(env, object).dav({
			method: "PUT",
			path: "/dav/calendars/alex/default/play.ics",
			headers: { "content-type": "text/calendar" },
			body: meeting("my-copy"),
		});
		expect(put.status).toBe(201);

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
		await runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) => {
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
		expect(sent).toEqual(["my-copy"]);
	});
});

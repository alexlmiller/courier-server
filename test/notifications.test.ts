// Alert levels, sign-in links and notification categories (docs/extensions/apns.md).
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { writeObject } from "../src/jmap/objects";
import { parseEmail } from "../src/mailcore";
import {
	alertPayload,
	fitPayload,
	inviteInfo,
	placeText,
	recordAlertSent,
	runAlert,
	whyLine,
} from "../src/push/alert";
import { startsIn } from "../src/push/event";
import { cleanLink, loginAnchors } from "../src/push/links";
import { alertReason, levelAllows } from "../src/push/policy";
import { runTriage } from "../src/triage";
import { loginLinks } from "./loginFixtures";

const AUTH = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com";

function mime(headers: string[], body: string, html = false): Uint8Array {
	return new TextEncoder().encode(
		[
			"From: Acme <login@example.com>",
			"To: alex@household.test",
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"Message-ID: <n-1@example.com>",
			`Content-Type: ${html ? "text/html" : "text/plain"}; charset=utf-8`,
			...headers,
			"",
			body,
			"",
		].join("\r\n"),
	);
}

const MAGIC_HTML =
	'<p>Hi!</p><a href="https://acme.example.com/help">Help</a> <a class="btn" href="https://acme.example.com/auth/magic?t=abc&amp;u=1"><b>Sign in to Acme</b></a>';

describe("sign-in links", () => {
	it("finds the sign-in anchor in HTML and only https links without userinfo", () => {
		const raw = mime(["Subject: Your magic link for Acme", AUTH], MAGIC_HTML, true);
		expect(loginLinks(raw, parseEmail(raw))).toEqual([
			"https://acme.example.com/auth/magic?t=abc&u=1",
		]);
		expect(cleanLink("http://acme.example/login")).toBeNull();
		expect(cleanLink("https://user:pw@acme.example/login")).toBeNull();
		expect(cleanLink(`https://acme.example/${"x".repeat(1100)}`)).toBeNull();
	});

	it("falls back to a plain-text URL and ignores mail that isn't about signing in", () => {
		const text = mime(
			["Subject: Log in to Acme", AUTH],
			"Use this link: https://acme.example.com/login/verify?token=xyz\r\nOr https://acme.example.com/blog",
		);
		expect(loginLinks(text, parseEmail(text))).toEqual([
			"https://acme.example.com/login/verify?token=xyz",
		]);
		for (const [subject, body] of [
			["Our December news", MAGIC_HTML],
			["Your monthly statement", '<a href="https://acme.example.com/login">Sign in</a>'],
			["Confirm your order", '<a href="https://acme.example.com/confirm?token=abc">Confirm</a>'],
			[
				"Our December news",
				'<a href="https://acme.example.com/news?token=abc">Continue to article</a>',
			],
		] as const) {
			const news = mime([`Subject: ${subject}`, AUTH], body, true);
			expect(loginLinks(news, parseEmail(news)), subject).toEqual([]);
		}
	});

	it("becomes a fact and a link alert only for authenticated mail", async () => {
		await runInDurableObject(namedStub(env, "n-facts"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const signed = mime(["Subject: Your magic link for Acme", AUTH], MAGIC_HTML, true);
			const p = parseEmail(signed);
			const t = runTriage(store, p, ["alex@household.test"], loginAnchors(signed, p));
			expect(t).toMatchObject({ importance: "high", reason: "sign-in link" });
			expect(t.facts).toContainEqual({
				kind: "loginLink",
				value: "https://acme.example.com/auth/magic?t=abc&u=1",
			});
			expect(alertReason(store, p, { loginLink: true, important: true })).toBe("link");

			const forged = mime(["Subject: Your magic link for Acme"], MAGIC_HTML, true);
			const f = parseEmail(forged);
			const ft = runTriage(store, f, ["alex@household.test"], loginAnchors(forged, f));
			expect(ft.facts.some((x) => x.kind === "loginLink")).toBe(false);
			expect(alertReason(store, f, { loginLink: true })).toBeNull();
		});
	});
});

describe("alert levels", () => {
	it("maps each level to its kinds", () => {
		for (const kind of ["code", "link"]) {
			expect(levelAllows("codes", kind)).toBe(true);
			expect(levelAllows("important", kind)).toBe(true);
		}
		expect(levelAllows("codes", "important")).toBe(false);
		expect(levelAllows("important", "contact")).toBe(true);
		expect(levelAllows("important", "other")).toBe(false);
		expect(levelAllows(undefined, "other")).toBe(false);
		expect(levelAllows("all", "other")).toBe(true);
	});

	it("sends each device only what its level allows, with the category", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = { key: btoa(String.fromCharCode(...der)), keyId: "K1", teamId: "T1" };
		await runInDurableObject(namedStub(env, "n-levels"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const raw = mime(["Subject: hello"], "hi");
			store.run(
				`INSERT INTO email (id, blob_id, thread_id, received_at, size, parsed) VALUES ('e1', 'b', 't1', 0, 1, ?)`,
				JSON.stringify(parseEmail(raw)),
			);
			for (const [id, level] of [
				["d-codes", "codes"],
				["d-imp", "important"],
				["d-all", "all"],
			] as const)
				writeObject(
					store,
					"PushDevice",
					{
						id,
						deviceToken: id.replace(/\W/g, "").padEnd(64, "a"),
						bundleId: "net.alexmiller.courier",
						environment: "sandbox",
						name: id,
						alertLevel: level,
					},
					"c",
				);
			const sent: { token: string; body: Record<string, Record<string, unknown>> }[] = [];
			const fetcher = (async (url: string, init: RequestInit) => {
				sent.push({
					token: String(url).split("/").pop() ?? "",
					body: JSON.parse(String(init.body)),
				});
				return new Response("", { status: 200 });
			}) as unknown as typeof fetch;
			const count = async (kind: "other" | "contact" | "link") => {
				sent.length = 0;
				await runAlert(store, cfg, { emailId: "e1", kind }, fetcher);
				return sent.length;
			};
			expect(await count("other")).toBe(1);
			expect(await count("contact")).toBe(2);
			expect(await count("link")).toBe(0);
			store.run(
				`INSERT INTO triage (email_id, importance, reason, category, facts, rules_version, cards)
				 VALUES ('e1', 'high', 'login', 'code', ?, 7, ?)`,
				JSON.stringify([{ kind: "loginLink", value: "https://example.com/login?t=xyz" }]),
				JSON.stringify([{ kind: "authentication", purpose: "signIn", actions: ["openLink"] }]),
			);
			expect(await count("link")).toBe(3);
			expect(sent[0]?.body.aps).toMatchObject({
				category: "SIGN_IN_LINK",
				"interruption-level": "time-sensitive",
			});
			// Each device's payload names that device.
			expect(sent.map((s) => (s.body as unknown as { deviceId: string }).deviceId).sort()).toEqual([
				"d-all",
				"d-codes",
				"d-imp",
			]);
		});
	});

	it("includes sender, subject, preview, and sure login code/link directly in APNs payloads", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = { key: btoa(String.fromCharCode(...der)), keyId: "K1", teamId: "T1" };
		await runInDurableObject(namedStub(env, "alerts-rich-content"), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			writeObject(
				store,
				"PushDevice",
				{
					id: "d1",
					deviceToken: "b".repeat(64),
					bundleId: "net.alexmiller.courier",
					environment: "sandbox",
					name: "iPhone",
					alertLevel: "all",
				},
				"c",
			);
			const insertEmail = (
				emailId: string,
				headers: string[],
				body: string,
				keyFacts?: unknown[],
			) => {
				const raw = mime(headers, body);
				const parsed = parseEmail(raw);
				store.run(
					`INSERT INTO email (id, blob_id, thread_id, received_at, size, subject, from_addr, preview, parsed)
					 VALUES (?, 'b', ?, 0, 1, ?, ?, ?, ?)`,
					emailId,
					`t-${emailId}`,
					parsed.subject,
					parsed.from?.[0]?.email ?? null,
					parsed.preview,
					JSON.stringify(parsed),
				);
				if (keyFacts) {
					store.run(
						`INSERT INTO triage (email_id, importance, reason, category, facts, rules_version, cards)
						 VALUES (?, 'high', 'login', 'code', ?, 7, ?)`,
						emailId,
						JSON.stringify(keyFacts),
						JSON.stringify([
							emailId === "e-code"
								? { kind: "authentication", purpose: "signIn", actions: ["copyCode"] }
								: { kind: "authentication", purpose: "reset", actions: ["openLink"] },
						]),
					);
				}
			};
			const sent: Record<string, unknown>[] = [];
			const fetcher = (async (_url: string, init: RequestInit) => {
				sent.push(JSON.parse(String(init.body)));
				return new Response("", { status: 200 });
			}) as unknown as typeof fetch;

			// Normal mail: sender title, subject subtitle, preview body.
			insertEmail(
				"e-mail",
				["From: Dana Whitlock <dana@example.test>", "Subject: Q2 roadmap"],
				"Here is the updated plan for Tuesday.",
			);
			await runAlert(store, cfg, { emailId: "e-mail", kind: "contact" }, fetcher);
			expect(sent[0]).toMatchObject({
				enriched: "1",
				aps: {
					alert: {
						title: "Dana Whitlock",
						subtitle: "Q2 roadmap",
						body: "Here is the updated plan for Tuesday.",
					},
					category: "MAIL",
				},
			});

			expect(sent[0]).toMatchObject({
				from: "dana@example.test",
				fromName: "Dana Whitlock",
				aps: { sound: "mail.caf", "interruption-level": "active", "thread-id": "t-e-mail" },
			});

			// Login code: the spaced code is the title, the sender the subtitle, normalized code for Copy Code.
			sent.length = 0;
			insertEmail(
				"e-code",
				["From: GitHub <noreply@github.com>", "Subject: Your GitHub sign-in code"],
				"Enter 482-913 to finish signing in.",
				[{ kind: "code", value: "482-913" }],
			);
			await runAlert(store, cfg, { emailId: "e-code", kind: "code" }, fetcher);
			expect(sent[0]).toMatchObject({
				code: "482913",
				enriched: "1",
				aps: {
					alert: {
						title: "482 913",
						subtitle: "GitHub · sign-in code",
						body: "Your GitHub sign-in code",
					},
					category: "SIGN_IN_CODE",
					"thread-id": "codes",
					"interruption-level": "time-sensitive",
				},
			});

			// Login link: what it does as the title, the host as the subtitle, cleaned link for Open Link.
			sent.length = 0;
			insertEmail(
				"e-link",
				["From: Linear <auth@linear.app>", "Subject: Reset your Linear password"],
				"Click the link below to pick a new password.",
				[{ kind: "loginLink", value: "https://linear.app/reset?t=xyz", linkKind: "reset" }],
			);
			await runAlert(store, cfg, { emailId: "e-link", kind: "link" }, fetcher);
			expect(sent[0]).toMatchObject({
				link: "https://linear.app/reset?t=xyz",
				enriched: "1",
				aps: {
					alert: {
						title: "Reset your Linear password",
						subtitle: "linear.app",
						body: "Reset your Linear password",
					},
					category: "SIGN_IN_LINK",
				},
			});
		});
	});
});

describe("alert text and sound", () => {
	it("keeps selected authenticated overrides time-sensitive during bursts without sign-in actions", async () => {
		await runInDurableObject(namedStub(env, "alerts-urgent"), (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const sender = "login@example.com";
			const parsed = parseEmail(mime([AUTH, "Subject: Seat alert"], "A window seat opened."));
			store.run(
				`INSERT INTO email (id, blob_id, thread_id, received_at, size, subject, from_addr, preview, parsed)
				VALUES ('seat', 'b', 'flight', 0, 1, 'Seat alert', ?, '', ?)`,
				sender,
				JSON.stringify(parsed),
			);
			writeObject(
				store,
				"Setting",
				{ id: "o", key: "alerts.senderOverrides", value: { [sender]: "alert" } },
				"c",
			);
			expect(runTriage(store, parsed, ["alex@household.test"], [])).toMatchObject({
				importance: "high",
			});
			expect(alertReason(store, parsed)).toBe("override");
			const aps = () => alertPayload(store, "seat", "override", 5)?.payload.aps;
			expect(aps()).toMatchObject({ "interruption-level": "passive" });
			writeObject(
				store,
				"Setting",
				{ id: "u", key: "alerts.timeSensitiveSenders", value: ["news@example.com"] },
				"c",
			);
			expect(aps()).toMatchObject({ "interruption-level": "passive" });
			writeObject(
				store,
				"Setting",
				{ id: "u", key: "alerts.timeSensitiveSenders", value: [sender.toUpperCase()] },
				"u",
			);
			expect(aps()).toMatchObject({
				"interruption-level": "time-sensitive",
				category: "MAIL",
				sound: "mail.caf",
				"thread-id": "flight",
			});
			expect(alertPayload(store, "seat", "other")?.payload.aps).toMatchObject({
				"interruption-level": "passive",
			});
			expect(alertReason(store, parseEmail(mime(["Subject: Seat alert"], "Forged")))).toBeNull();
		});
	});

	it("adds why it alerted, and quiets kind other and bursts without collapsing them", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
		);
		const cfg = { key: btoa(String.fromCharCode(...der)), keyId: "K1", teamId: "T1" };
		await runInDurableObject(namedStub(env, "alerts-why-quiet"), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			writeObject(
				store,
				"PushDevice",
				{
					id: "d1",
					deviceToken: "c".repeat(64),
					bundleId: "net.alexmiller.courier",
					environment: "sandbox",
					alertLevel: "all",
				},
				"c",
			);
			const add = (id: string, replyAsk: string | null) => {
				const raw = mime(["Subject: Lease"], "Two things to confirm before I sign.");
				const parsed = parseEmail(raw);
				store.run(
					`INSERT INTO email (id, blob_id, thread_id, received_at, size, subject, from_addr, preview, parsed)
					 VALUES (?, 'b', ?, 0, 1, ?, ?, ?, ?)`,
					id,
					`t-${id}`,
					parsed.subject,
					parsed.from?.[0]?.email ?? null,
					parsed.preview,
					JSON.stringify(parsed),
				);
				store.run(
					`INSERT INTO triage (email_id, importance, reason, category, facts, reply_ask, rules_version)
					 VALUES (?, 'high', 'known contact', 'person', '[]', ?, 7)`,
					id,
					replyAsk,
				);
			};
			const sent: Record<string, Record<string, unknown>>[] = [];
			const headers: (string | null)[] = [];
			const fetcher = (async (_url: string, init: RequestInit) => {
				sent.push(JSON.parse(String(init.body)));
				headers.push(new Headers(init.headers).get("apns-collapse-id"));
				return new Response("", { status: 200 });
			}) as unknown as typeof fetch;
			add("w1", "Can you confirm by Thursday?");
			await runAlert(store, cfg, { emailId: "w1", kind: "contact" }, fetcher);
			expect(sent[0]?.aps?.alert).toMatchObject({
				body: "Can you confirm by Thursday?\nTwo things to confirm before I sign.",
			});
			// Never a label: with no ask or fact, the preview alone.
			sent.length = 0;
			add("w2", null);
			await runAlert(store, cfg, { emailId: "w2", kind: "contact" }, fetcher);
			expect(sent[0]?.aps?.alert).toMatchObject({ body: "Two things to confirm before I sign." });
			// Kind other arrives silently.
			sent.length = 0;
			await runAlert(store, cfg, { emailId: "w2", kind: "other" }, fetcher);
			expect(sent[0]?.aps).toMatchObject({ "interruption-level": "passive" });
			expect(sent[0]?.aps?.sound).toBeUndefined();
			// After 3 in a minute, mail keeps its own alert and sender but goes quiet.
			for (let i = 0; i < 3; i++) recordAlertSent(store, Date.now());
			sent.length = 0;
			headers.length = 0;
			await runAlert(store, cfg, { emailId: "w1", kind: "contact" }, fetcher);
			expect(sent[0]?.aps).toMatchObject({
				"interruption-level": "passive",
				alert: { title: "Acme", subtitle: "Lease" },
			});
			expect(sent[0]?.aps?.sound).toBeUndefined();
			expect(headers[0]).toBe("w1");
		});
	});
});

describe("invitation text", () => {
	it("finds a stored override by its instant when the request writes it in UTC", async () => {
		await runInDurableObject(namedStub(env, "alerts-invite-rid"), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const lines = (...l: string[]) => ["BEGIN:VCALENDAR", ...l, "END:VCALENDAR"].join("\r\n");
			store.run(
				"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'default', 'Personal', 1)",
			);
			const first = Date.UTC(2026, 11, 10, 17);
			store.run(
				"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, component, start_at, end_at, bounds_v) VALUES ('s1', 'c1', 's1.ics', 'standup', ?, 1, 0, 'VEVENT', ?, ?, 4)",
				lines(
					"BEGIN:VEVENT",
					"UID:standup",
					"SUMMARY:Standup",
					"DTSTART;TZID=America/Denver:20261210T100000",
					"DTEND;TZID=America/Denver:20261210T110000",
					"RRULE:FREQ=WEEKLY;COUNT=10",
					"END:VEVENT",
					"BEGIN:VEVENT",
					"UID:standup",
					"RECURRENCE-ID;TZID=America/Denver:20261224T100000",
					"SUMMARY:Standup, holiday edition",
					"DTSTART;TZID=America/Denver:20261224T100000",
					"DTEND;TZID=America/Denver:20261224T110000",
					"END:VEVENT",
				),
				first,
				first + 64 * 24 * 3_600_000,
			);
			store.run(
				"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, summary, ics, state, email_id, created_at) VALUES ('m1', 'in', 'REQUEST', 'standup', 'lee@example.com', '[]', 'Standup', ?, 'applied', 'e1', 0)",
				lines(
					"BEGIN:VEVENT",
					"UID:standup",
					"RECURRENCE-ID:20261224T170000Z",
					"DTSTART:20261224T170000Z",
					"DTEND:20261224T180000Z",
					"SUMMARY:Standup",
					"END:VEVENT",
				),
			);
			const info = inviteInfo(store, "e1", Date.UTC(2026, 11, 9));
			expect(info).toMatchObject({
				title: "Standup, holiday edition",
				start: Date.UTC(2026, 11, 24, 17),
			});
		});
	});

	it("names a zoned occurrence, hides meeting pins, and skips declined and zero-length events", async () => {
		await runInDurableObject(namedStub(env, "alerts-invite-2"), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const H = 3_600_000;
			const lines = (...l: string[]) => ["BEGIN:VCALENDAR", ...l, "END:VCALENDAR"].join("\r\n");
			store.run(
				"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'default', 'Personal', 1)",
			);
			const obj = (
				id: string,
				uid: string,
				data: string,
				start: number | null,
				end: number | null,
			) =>
				store.run(
					"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, component, start_at, end_at, bounds_v) VALUES (?, 'c1', ?, ?, ?, 1, 0, 'VEVENT', ?, ?, 4)",
					id,
					`${id}.ics`,
					uid,
					data,
					start,
					end,
				);
			const itip = (id: string, uid: string, emailId: string, request: string) =>
				store.run(
					"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, summary, ics, state, email_id, created_at) VALUES (?, 'in', 'REQUEST', ?, 'lee@example.com', '[]', 'Standup', ?, 'applied', ?, 0)",
					id,
					uid,
					request,
					emailId,
				);
			store.run(
				"INSERT INTO identity (id, name, email) VALUES ('i1', 'Alex', 'alex@household.test')",
			);
			// Weekly at 10:00 Denver (17:00 UTC in December), Thursdays from Dec 10.
			const first = Date.UTC(2026, 11, 10, 17);
			obj(
				"s1",
				"standup",
				lines(
					"BEGIN:VEVENT",
					"UID:standup",
					"SUMMARY:Standup",
					"DTSTART;TZID=America/Denver:20261210T100000",
					"DTEND;TZID=America/Denver:20261210T110000",
					"RRULE:FREQ=WEEKLY;COUNT=10",
					"LOCATION:Room 4B https://meet.example/room;pin=1234",
					"END:VEVENT",
				),
				first,
				first + 63 * 24 * H + H,
			);
			// The request names the Dec 24 occurrence in its own zone.
			itip(
				"m1",
				"standup",
				"e1",
				lines(
					"BEGIN:VEVENT",
					"UID:standup",
					"RECURRENCE-ID;TZID=America/Denver:20261224T100000",
					"DTSTART;TZID=America/Denver:20261224T100000",
					"DTEND;TZID=America/Denver:20261224T110000",
					"SUMMARY:Standup",
					"END:VEVENT",
				),
			);
			const dec24 = Date.UTC(2026, 11, 24, 17);
			// Declined, zero-length and one that does conflict.
			const ev = (uid: string, summary: string, s: number, e: number, extra: string[] = []) => {
				const z = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
				obj(
					uid,
					uid,
					lines(
						"BEGIN:VEVENT",
						`UID:${uid}`,
						`SUMMARY:${summary}`,
						`DTSTART:${z(s)}`,
						`DTEND:${z(e)}`,
						...extra,
						"END:VEVENT",
					),
					s,
					e,
				);
			};
			ev("dec", "Declined thing", dec24, dec24 + H, [
				"ATTENDEE;PARTSTAT=DECLINED:mailto:alex@household.test",
			]);
			ev("zero", "Milestone", dec24 + H / 4, dec24 + H / 4);
			ev("real", "Lunch", dec24 + H / 2, dec24 + 2 * H);
			const info = inviteInfo(store, "e1", Date.UTC(2026, 11, 9));
			expect(info).toMatchObject({
				start: dec24,
				end: dec24 + H,
				location: "Room 4B meet.example",
				complete: true,
			});
			expect(info?.conflicts.map((c) => c.title)).toEqual(["Lunch"]);

			// A floating appointment nearby can't be compared: no "free" claim.
			obj(
				"fl",
				"fl",
				lines(
					"BEGIN:VEVENT",
					"UID:fl",
					"SUMMARY:Haircut",
					"DTSTART:20261224T090000",
					"DTEND:20261224T100000",
					"END:VEVENT",
				),
				Date.UTC(2026, 11, 24, 9),
				Date.UTC(2026, 11, 24, 10),
			);
			expect(inviteInfo(store, "e1", Date.UTC(2026, 11, 9))?.complete).toBe(false);
		});
	});

	it("reads the event's time and place and finds what it overlaps", async () => {
		await runInDurableObject(namedStub(env, "alerts-invite"), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const H = 3_600_000;
			const t0 = Date.UTC(2026, 11, 11, 14);
			const z = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
			const ics = (
				uid: string,
				summary: string,
				start: number,
				end: number,
				extra: string[] = [],
			) =>
				[
					"BEGIN:VCALENDAR",
					"BEGIN:VEVENT",
					`UID:${uid}`,
					`SUMMARY:${summary}`,
					`DTSTART:${z(start)}`,
					`DTEND:${z(end)}`,
					...extra,
					"END:VEVENT",
					"END:VCALENDAR",
				].join("\r\n");
			store.run(
				"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'default', 'Personal', 1)",
			);
			const obj = (id: string, uid: string, data: string, start: number, end: number | null) =>
				store.run(
					"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, component, start_at, end_at, bounds_v) VALUES (?, 'c1', ?, ?, ?, 1, 0, 'VEVENT', ?, ?, 4)",
					id,
					`${id}.ics`,
					uid,
					data,
					start,
					end,
				);
			const itip = (id: string, uid: string, emailId: string, request = "") =>
				store.run(
					"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, summary, ics, state, email_id, created_at) VALUES (?, 'in', 'REQUEST', ?, 'lee@example.com', '[]', 'Design review', ?, 'applied', ?, 0)",
					id,
					uid,
					request,
					emailId,
				);
			const now = t0 - 24 * H;
			obj(
				"o1",
				"inv-1",
				ics("inv-1", "Design review", t0, t0 + H, [
					"LOCATION:Room 4B https://meet.example.com/j/1?pwd=secret",
					'ORGANIZER;CN="Lee Park":mailto:lee@example.com',
				]),
				t0,
				t0 + H,
			);
			obj("o2", "den-1", ics("den-1", "Dentist", t0 + H / 2, t0 + 2 * H), t0 + H / 2, t0 + 2 * H);
			// A daily series at 14:15 overlaps every day; its stored bounds span the series.
			obj(
				"o3",
				"series",
				ics("series", "Doctor", t0 - 48 * H + H / 4, t0 - 48 * H + H / 2, [
					"RRULE:FREQ=DAILY",
					"CLASS:PRIVATE",
				]),
				t0 - 48 * H + H / 4,
				null,
			);
			obj("o4", "later", ics("later", "Dinner", t0 + 3 * H, t0 + 4 * H), t0 + 3 * H, t0 + 4 * H);
			obj("o5", "free", ics("free", "Focus", t0, t0 + H, ["TRANSP:TRANSPARENT"]), t0, t0 + H);
			obj("o6", "copy", ics("copy", "Design review", t0, t0 + H), t0, t0 + H);
			itip("m1", "inv-1", "e-inv");
			expect(inviteInfo(store, "e-inv", now)).toEqual({
				title: "Design review",
				start: t0,
				end: t0 + H,
				location: "Room 4B meet.example.com",
				organizer: "Lee Park",
				conflicts: [
					{ title: "Busy", start: t0 + H / 4 },
					{ title: "Dentist", start: t0 + H / 2 },
				],
				complete: true,
			});
			expect(inviteInfo(store, "e-none")).toBeNull();

			// A weekly series is one meeting long, at the occurrence its RECURRENCE-ID names.
			const w0 = Date.UTC(2026, 11, 14, 17);
			obj(
				"o7",
				"weekly",
				ics("weekly", "Planning", w0, w0 + H, ["RRULE:FREQ=WEEKLY;COUNT=4"]),
				w0,
				w0 + 21 * 24 * H + H,
			);
			itip("m2", "weekly", "e-weekly");
			expect(inviteInfo(store, "e-weekly", now)).toMatchObject({ start: w0, end: w0 + H });
			itip(
				"m3",
				"weekly",
				"e-weekly-3",
				[
					"BEGIN:VCALENDAR",
					"BEGIN:VEVENT",
					"UID:weekly",
					`RECURRENCE-ID:${z(w0 + 14 * 24 * H)}`,
					"END:VEVENT",
					"END:VCALENDAR",
				].join("\r\n"),
			);
			expect(inviteInfo(store, "e-weekly-3", now)).toMatchObject({
				start: w0 + 14 * 24 * H,
				end: w0 + 14 * 24 * H + H,
			});

			// All-day and floating times have no instant, so no time, conflicts or "You're free".
			const allDay = [
				"BEGIN:VCALENDAR",
				"BEGIN:VEVENT",
				"UID:day",
				"SUMMARY:Offsite",
				"DTSTART;VALUE=DATE:20261210",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n");
			obj("o8", "day", allDay, Date.UTC(2026, 11, 10), Date.UTC(2026, 11, 11));
			itip("m4", "day", "e-day");
			expect(inviteInfo(store, "e-day", now)).toMatchObject({
				start: null,
				end: null,
				conflicts: [],
				complete: false,
			});
			const floating = allDay
				.replace("UID:day", "UID:float")
				.replace("DTSTART;VALUE=DATE:20261210", "DTSTART:20261210T090000");
			obj("o9", "float", floating, Date.UTC(2026, 11, 10, 9), Date.UTC(2026, 11, 10, 9));
			itip("m5", "float", "e-float");
			expect(inviteInfo(store, "e-float", now)).toMatchObject({ start: null });

			// A task isn't an event: the alert keeps the mail's text.
			store.run(
				"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, component, start_at, end_at) VALUES ('o10', 'c1', 'o10.ics', 'task', ?, 1, 0, 'VTODO', ?, ?)",
				"BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:task\r\nSUMMARY:File taxes\r\nEND:VTODO\r\nEND:VCALENDAR",
				t0,
				t0,
			);
			itip("m6", "task", "e-task");
			expect(inviteInfo(store, "e-task", now)).toBeNull();
		});
	});

	it("cuts an oversized payload so it is still delivered", () => {
		const big = {
			aps: { alert: { title: "Design review", subtitle: "in 2 min", body: "é".repeat(2000) } },
			accountId: "a1",
			guests: Array.from({ length: 10 }, () => "名".repeat(100)),
			kind: "event",
		};
		const fit = fitPayload(big);
		expect(
			new TextEncoder().encode(JSON.stringify({ ...fit, deviceId: "x".repeat(64) })).length,
		).toBeLessThan(4096);
		expect(fit.accountId).toBe("a1");
		expect(fit.guests).toBeUndefined();
		const small = { aps: { alert: { title: "t", body: "b" } }, accountId: "a1" };
		expect(fitPayload(small)).toBe(small);
		// A long id (CalDAV takes a 4 KB UID) goes too, and the alert still arrives.
		const longId = fitPayload({
			aps: { alert: { title: "Standup", body: "in 10 min" }, category: "EVENT" },
			accountId: "a1",
			kind: "event",
			uid: "u".repeat(4100),
			eventHref: `/dav/${"h".repeat(4100)}`,
		});
		expect(new TextEncoder().encode(JSON.stringify(longId)).length).toBeLessThanOrEqual(3900);
		expect(longId).toMatchObject({ aps: { alert: { title: "courier" } }, accountId: "a1" });
		expect(longId.aps).not.toHaveProperty("category");
	});

	it("shows a place, never a bare link, as the place", () => {
		expect(placeText("https://zoom.example/j/1?pwd=x")).toBe("");
		expect(placeText("HTTPS://webex.example/meet/lee")).toBe("");
		expect(placeText("Room 4B https://meet.example/room;pin=1234")).toBe("Room 4B meet.example");
	});

	it("says how long ago a snoozed meeting started", () => {
		expect(startsIn(0, 2 * 60_000)).toBe("now");
		expect(startsIn(0, 40 * 60_000)).toBe("started 40 min ago");
		expect(startsIn(0, 90 * 60_000)).toBe("started 1 hr 30 min ago");
		expect(startsIn(0, 120 * 60_000)).toBe("started 2 hr ago");
		expect(startsIn(10 * 60_000, 0)).toBe("in 10 min");
	});

	it("says why without a label", () => {
		expect(whyLine(null, JSON.stringify([{ kind: "tracking", value: "1Z999" }]))).toBe(
			"Tracking 1Z999",
		);
		expect(whyLine(null, JSON.stringify([{ kind: "code", value: "123456" }]))).toBeNull();
		expect(whyLine("Can you sign by Friday?", null)).toBe("Can you sign by Friday?");
		expect(whyLine("x".repeat(200), null)?.length).toBe(90);
	});
});

describe("sign-in links with bad entities", () => {
	it("never throws on an out-of-range numeric entity", () => {
		expect(cleanLink("https://acme.example/login?t=&#x110000;")).toBe(
			"https://acme.example/login?t=%EF%BF%BD",
		);
		expect(cleanLink("https://acme.example/login?t=&#99999999999;")).not.toBeNull();
		const raw = mime(
			["Subject: Your magic link for Acme", AUTH],
			'<a href="https://acme.example.com/auth/magic?t=&#x110000;">Sign in</a>',
			true,
		);
		expect(() => loginLinks(raw, parseEmail(raw))).not.toThrow();
	});
});

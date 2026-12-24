// Regression tests for review round 8: ingest, mailcore, push and iMIP findings.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { authenticatedFrom, spamVerdict, trustedAuthResults } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { address } from "../src/dav/ical";
import { runItipOut } from "../src/dav/imip";
import { applyIncoming } from "../src/dav/scheduling";
import { contentHash } from "../src/ingest/dedupe";
import type { Actor } from "../src/jmap/audit";
import { writeObject } from "../src/jmap/objects";
import {
	buildEmail,
	icalBounds,
	icalExpand,
	MailcoreError,
	type ParsedEmail,
	parseEmail,
} from "../src/mailcore";
import { runAlert } from "../src/push/alert";
import { forgetProviderToken, sendApns } from "../src/push/apns";
import { anchors } from "../src/push/links";
import { alertReason, override, SENDER_OVERRIDES_KEY } from "../src/push/policy";
import { replyAsk } from "../src/triage/rules";
import { ulid, ulidTime } from "../src/util/ids";
import { loginLinks } from "./loginFixtures";

const AUTH = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com";
const enc = new TextEncoder();

function mime(headers: string[], body: string, type = "text/plain"): Uint8Array {
	return enc.encode(
		[
			"From: Acme <login@example.com>",
			"To: alex@household.test",
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"Message-ID: <r8@example.com>",
			`Content-Type: ${type}; charset=utf-8`,
			...headers,
			"",
			body,
			"",
		].join("\r\n"),
	);
}

const ar = (value: string) =>
	({ headers: [["Authentication-Results", value]] }) as Pick<ParsedEmail, "headers">;

async function p8(): Promise<string> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const der = new Uint8Array(
		(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
	);
	return btoa(String.fromCharCode(...der));
}

describe("P0: recurrence rules that multiply BY lists", () => {
	const n = (max: number) => Array.from({ length: max }, (_, i) => i).join(",");
	const ics = (rule: string) =>
		`BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:bomb\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:20270101T000000Z\r\nDURATION:PT1S\r\nRRULE:${rule}\r\nORGANIZER:mailto:org@example.org\r\nATTENDEE:mailto:alex@household.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
	const bomb = ics(`FREQ=YEARLY;BYHOUR=${n(24)};BYMINUTE=${n(60)};BYSECOND=${n(60)}`);

	it("is refused by mailcore before any expansion", () => {
		const t = Date.now();
		expect(() => icalBounds(bomb)).toThrow(MailcoreError);
		expect(() => icalExpand(bomb, 0, Number.MAX_SAFE_INTEGER, true)).toThrow(MailcoreError);
		expect(Date.now() - t).toBeLessThan(2000);
		expect(icalBounds(ics("FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9,15")).start).not.toBeNull();
	});

	it("is ignored in an incoming invitation", () => {
		const msg = bomb.replace("VERSION:2.0\r\n", "VERSION:2.0\r\nMETHOD:REQUEST\r\n");
		const r = applyIncoming(msg, "org@example.org", new Set(["alex@household.test"]), null);
		expect(r).toMatchObject({ action: "ignore", detail: "RRULE has too many BY values" });
	});

	it("counts a series that ends exactly at the instance limit as bounded", () => {
		const b = icalBounds(ics("FREQ=MINUTELY;COUNT=20000"));
		expect(b.end).toBe(Date.UTC(2027, 0, 1) + 19_999 * 60_000 + 1000);
	});
});

describe("P0: sign-in link scan stays linear", () => {
	it("scans a 250 KB body of unterminated anchors quickly", () => {
		const evil = `<a href="x" `.repeat(Math.ceil((250 * 1024) / 12));
		let t = Date.now();
		expect(anchors(evil)).toEqual([]);
		expect(Date.now() - t).toBeLessThan(500);
		const raw = mime(["Subject: Your sign-in link", AUTH], evil, "text/html");
		const p = parseEmail(raw);
		t = Date.now();
		expect(loginLinks(raw, p)).toEqual([]);
		expect(Date.now() - t).toBeLessThan(1000);
		// Many anchors without a closing tag.
		const open = '<a href="https://a.example/x">x '.repeat(8000);
		t = Date.now();
		anchors(open);
		expect(Date.now() - t).toBeLessThan(500);
	});

	it("reads only DMARC-passing mail and tests the path, not the host", () => {
		const html =
			"<a href=\"https://login.example.com/blog\">Read more</a> <a href='https://acme.example.com/auth/magic?t=1'>Go</a>";
		const signed = mime(["Subject: Sign in to Acme", AUTH], html, "text/html");
		expect(loginLinks(signed, parseEmail(signed))).toEqual([
			"https://acme.example.com/auth/magic?t=1",
		]);
		const unsigned = mime(["Subject: Sign in to Acme"], html, "text/html");
		expect(loginLinks(unsigned, parseEmail(unsigned))).toEqual([]);
		const text = mime(
			["Subject: Log in to Acme", AUTH],
			"Open https://acme.example.com/login?t=abc. Or https://signin.example.com/news.",
		);
		expect(loginLinks(text, parseEmail(text))).toEqual(["https://acme.example.com/login?t=abc"]);
	});
});

describe("P0: From after the header cap", () => {
	it("fails closed when From fields hide past the kept headers", () => {
		const filler = Array.from({ length: 500 }, (_, i) => `X-F${i}: v`);
		const raw = mime([AUTH, ...filler, "From: ceo@example.com"], "hi");
		const p = parseEmail(raw);
		expect(p.fromCount).toBe(2);
		expect(p.headersTruncated).toBe(true);
		expect(authenticatedFrom(p)).toHaveProperty("error");
		const ok = parseEmail(mime([AUTH], "hi"));
		expect(authenticatedFrom(ok)).toEqual({ address: "login@example.com" });
	});
});

describe("P1: parts after a nested message", () => {
	it("lists the attachment that follows a message/rfc822 part", () => {
		const raw = enc.encode(
			'From: a@example.com\r\nContent-Type: multipart/mixed; boundary="B"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\nhi\r\n--B\r\nContent-Type: message/rfc822\r\n\r\nFrom: b@example.com\r\nContent-Type: multipart/mixed; boundary="I"\r\n\r\n--I\r\nContent-Type: text/plain\r\n\r\none\r\n--I\r\nContent-Type: text/plain\r\n\r\ntwo\r\n--I--\r\n\r\n--B\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="late.pdf"\r\n\r\n%PDF\r\n--B--\r\n',
		);
		const p = parseEmail(raw);
		const late = p.parts.find((x) => x.name === "late.pdf");
		expect(late && p.attachments.includes(late.partId)).toBe(true);
	});
});

describe("P1: Authentication-Results tokenizer", () => {
	it("keeps an escaped quote inside its quoted string", () => {
		const forged = ar(
			'mx.cloudflare.net; dmarc=fail reason="a\\" header.p=none \\"b" header.p=reject header.from=x.example',
		);
		expect(trustedAuthResults(forged)?.dmarcPolicy).toBe("reject");
		expect(spamVerdict(forged).junk).toBe(true);
	});

	it("reads p= in a comment, prefers a passing DKIM signature, and handles method versions", () => {
		const r = trustedAuthResults(
			ar(
				"mx.cloudflare.net; dkim=fail header.d=a.example; dkim/1=pass header.d=b.example; dmarc=fail (dis=none;p=reject) header.from=b.example",
			),
		);
		expect(r).toMatchObject({ dkim: "pass", dmarc: "fail", dmarcPolicy: "reject" });
		expect(trustedAuthResults(ar("mx.cloudflare.net; dmarc=fail (sp=reject)"))?.dmarcPolicy).toBe(
			null,
		);
	});

	it("takes the domain after the last @", () => {
		const parsed = {
			headers: [
				["Authentication-Results", "mx.cloudflare.net; dmarc=pass header.from=org.example"],
				["From", "x"],
			] as [string, string][],
			from: [{ name: null, email: '"a@evil.example"@org.example' }],
			fromCount: 1,
			headersTruncated: false,
		};
		expect(authenticatedFrom(parsed)).toHaveProperty("address");
	});
});

describe("P1: addresses that would inject into a header", () => {
	it("refuses them in mailcore and in iCalendar addresses", () => {
		const d = (email: string) => ({
			messageId: "m@x",
			from: [{ name: null, email: "a@x" }],
			to: [{ name: null, email }],
			sentAt: 0,
		});
		expect(() => buildEmail(d("a@x>, <evil@attacker.example"))).toThrow(MailcoreError);
		expect(() => buildEmail(d("a@x,evil@attacker.example"))).toThrow(MailcoreError);
		expect(buildEmail(d("b@x")).length).toBeGreaterThan(0);
		expect(address("mailto:a@x>, <evil@y")).toBeNull();
		expect(address("mailto:Bob@Example.org")).toBe("bob@example.org");
	});

	it("marks an iTIP message failed instead of retrying it", async () => {
		await runInDurableObject(namedStub(env, "r8-itip"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			state.storage.sql.exec(
				"INSERT INTO identity (id, name, email) VALUES ('i1', 'Alex', 'alex@household.test')",
			);
			state.storage.sql.exec(
				"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, summary, ics, state, created_at) VALUES ('t1', 'out', 'REQUEST', 'u', 'alex@household.test', ?, 'x', 'BEGIN:VCALENDAR', 'pending', 0)",
				JSON.stringify(["a@x>, <evil@attacker.example"]),
			);
			await runItipOut(
				{ store, bucket: env.BLOBS, domain: "household.test", sendEnabled: true },
				"t1",
			);
			expect(
				state.storage.sql
					.exec<{ state: string }>("SELECT state FROM itip_message WHERE id = 't1'")
					.one().state,
			).toBe("failed");
		});
	});
});

describe("P2: alert policy", () => {
	it("matches sender overrides case-insensitively", async () => {
		await runInDurableObject(namedStub(env, "r8-override"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{
						id: "s1",
						key: SENDER_OVERRIDES_KEY,
						value: { "Boss@Org.Example": "alert", "@Quiet.Example": "quiet" },
					},
					"c",
				),
			);
			expect(override(store, "boss@org.example")).toBe("alert");
			expect(override(store, "news@quiet.example")).toBe("quiet");
		});
	});

	it("never treats a Grafana alert as a sign-in code", async () => {
		await runInDurableObject(namedStub(env, "r8-grafana"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const raw = enc.encode(
				[
					"From: alerts@ops.grafana.net",
					"To: alex@household.test",
					"Subject: [FIRING:1] security scan 4821 failures",
					"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=ops.grafana.net",
					"",
					"x",
					"",
				].join("\r\n"),
			);
			expect(alertReason(store, parseEmail(raw))).toBeNull();
		});
	});

	it("doesn't ask for a reply to sign-in link mail", () => {
		const parsed = parseEmail(
			mime(["Subject: Sign in", AUTH], "Can you click the link below to sign in?"),
		);
		const input = { parsed, authFrom: "login@example.com", contact: true, override: null };
		expect(replyAsk(input, ["alex@household.test"])).not.toBeNull();
		expect(
			replyAsk(
				{
					...input,
					parsed: parseEmail(
						mime(
							["Subject: Sign in", AUTH],
							"Can you click the link below to sign in? https://example.com/login?t=abc",
						),
					),
				},
				["alex@household.test"],
			),
		).toBeNull();
	});
});

describe("P2: APNs", () => {
	const target = {
		deviceToken: "ab".repeat(32),
		bundleId: "net.alexmiller.courier",
		environment: "sandbox" as const,
	};

	it("retries once with a fresh provider token", async () => {
		forgetProviderToken();
		const cfg = { key: await p8(), keyId: "K", teamId: "T" };
		const auth: string[] = [];
		const fetcher = async (_u: string, init: RequestInit) => {
			auth.push((init.headers as Record<string, string>).authorization ?? "");
			return auth.length === 1
				? new Response(JSON.stringify({ reason: "ExpiredProviderToken" }), { status: 403 })
				: new Response(null, { status: 200 });
		};
		const r = await sendApns(cfg, target, {}, { fetcher: fetcher as unknown as typeof fetch });
		expect(r).toEqual({ ok: true });
		expect(auth).toHaveLength(2);
		expect(auth[0]).not.toBe(auth[1]);
	});

	it("sends to every device in parallel; one failure doesn't stop the rest", async () => {
		await runInDurableObject(namedStub(env, "r8-fanout"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const emailId = "e1";
			store.run(
				`INSERT INTO email (id, blob_id, thread_id, received_at, size, parsed) VALUES ('e1', 'b', 't1', 0, 1, ?)`,
				JSON.stringify(parseEmail(mime([], "x"))),
			);
			for (const t of ["01", "02", "03"])
				store.tx(() =>
					writeObject(
						store,
						"PushDevice",
						{
							id: `d${t}`,
							deviceToken: t.repeat(32),
							bundleId: "net.alexmiller.courier",
							environment: "sandbox",
							alertLevel: "all",
						},
						"c",
					),
				);
			let inFlight = 0;
			let peak = 0;
			const fetcher = async (url: string) => {
				inFlight++;
				peak = Math.max(peak, inFlight);
				await new Promise((r) => setTimeout(r, 20));
				inFlight--;
				if (url.endsWith("02".repeat(32))) throw new Error("network");
				return new Response(null, { status: 200 });
			};
			const cfg = { key: await p8(), keyId: "K", teamId: "T" };
			const out = await runAlert(
				store,
				cfg,
				{ emailId, kind: "other" },
				fetcher as unknown as typeof fetch,
			);
			expect(out).toEqual({ sent: 2, removed: 0, failed: 1 });
			expect(peak).toBe(3);
		});
	});

	it("stores device tokens lowercase, so case can't register a duplicate", async () => {
		const owner: Actor = { kind: "owner" };
		const set = async (deviceToken: string) => {
			const r = await namedStub(env, "r8-devices").jmap(
				{
					using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/apns"],
					methodCalls: [
						[
							"PushDevice/set",
							{
								accountId: "alex",
								create: { d: { deviceToken, bundleId: "net.alexmiller.courier" } },
							},
							"0",
						],
					],
				},
				owner,
			);
			return (JSON.parse(r.body) as { methodResponses: [string, Record<string, unknown>][] })
				.methodResponses[0]?.[1] as Record<string, Record<string, unknown>>;
		};
		expect(Object.keys((await set("ab".repeat(32))).created ?? {})).toEqual(["d"]);
		expect((await set("AB".repeat(32))).notCreated?.d).toMatchObject({ type: "alreadyExists" });
	});
});

describe("P3: small fixes", () => {
	it("encodes a fractional time in a ULID", () => {
		const id = ulid(1_700_000_000_000.7);
		expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(ulidTime(id)).toBe(1_700_000_000_000);
	});

	it("doesn't read a header line without a colon as a transit field", async () => {
		const a = await contentHash(enc.encode("Subject: x\r\nReceivedx\r\n\r\nbody"));
		const b = await contentHash(enc.encode("Subject: x\r\nReceivedy\r\n\r\nbody"));
		expect(a).not.toBe(b);
	});

	it("accepts the auth scheme in any case", async () => {
		const res = await exports.default.fetch(
			new Request("https://mail.test/.well-known/jmap", {
				headers: { authorization: "bearer test-token" },
			}),
		);
		expect(res.status).not.toBe(401);
		const bad = await exports.default.fetch(
			new Request("https://mail.test/.well-known/jmap", {
				headers: { authorization: "bearer wrong" },
			}),
		);
		expect(bad.status).toBe(401);
	});
});

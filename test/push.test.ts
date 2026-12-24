import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { writeObject } from "../src/jmap/objects";
import type { ParsedEmail } from "../src/mailcore";
import { providerToken, sendApns } from "../src/push/apns";
import { alertReason, isBulk, isCode } from "../src/push/policy";

function parsed(p: Partial<ParsedEmail>): ParsedEmail {
	return {
		subject: null,
		preview: "",
		headers: [],
		from: null,
		fromCount: (p.headers ?? []).filter(([n]) => n.toLowerCase() === "from").length,
		headersTruncated: false,
		...p,
	} as ParsedEmail;
}

async function p8(): Promise<{ pem: string; publicKey: CryptoKey }> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const der = new Uint8Array(
		(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
	);
	const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
	return { pem, publicKey: pair.publicKey };
}

const fromB64url = (s: string) =>
	Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

describe("alert policy", () => {
	it("recognizes codes and bulk mail", () => {
		expect(isCode(parsed({ subject: "Your verification code is 482913" }))).toBe(true);
		expect(isCode(parsed({ subject: "Sign in to Example", preview: "Use code ABC-123" }))).toBe(
			true,
		);
		expect(isCode(parsed({ subject: "Invoice 2026-12" }))).toBe(false);
		expect(isBulk(parsed({ headers: [["List-Id", "<dev.example.org>"]] }))).toBe(true);
		expect(isBulk(parsed({ headers: [["Auto-Submitted", "auto-generated"]] }))).toBe(true);
		expect(isBulk(parsed({ headers: [["Auto-Submitted", "no"]] }))).toBe(false);
	});
});

describe("APNs", () => {
	it("signs an ES256 provider token and posts to the device", async () => {
		const { pem, publicKey } = await p8();
		const cfg = { key: pem, keyId: "KEY1234567", teamId: "TEAM123456" };
		const jwt = await providerToken(cfg, 1_800_000_000_000);
		const [h, c, s] = jwt.split(".") as [string, string, string];
		expect(JSON.parse(new TextDecoder().decode(fromB64url(h)))).toEqual({
			alg: "ES256",
			kid: "KEY1234567",
		});
		expect(JSON.parse(new TextDecoder().decode(fromB64url(c))).iss).toBe("TEAM123456");
		const valid = await crypto.subtle.verify(
			{ name: "ECDSA", hash: "SHA-256" },
			publicKey,
			fromB64url(s),
			new TextEncoder().encode(`${h}.${c}`),
		);
		expect(valid).toBe(true);

		const seen: Request[] = [];
		const target = {
			deviceToken: "ab".repeat(32),
			bundleId: "net.alexmiller.courier",
			environment: "sandbox" as const,
		};
		const ok = await sendApns(
			cfg,
			target,
			{ aps: {} },
			{
				collapseId: "e1",
				fetcher: (async (url: string, init: RequestInit) => {
					seen.push(new Request(url, init));
					return new Response(null, { status: 200 });
				}) as typeof fetch,
			},
		);
		expect(ok).toEqual({ ok: true });
		expect(seen[0]?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${"ab".repeat(32)}`);
		expect(seen[0]?.headers.get("apns-topic")).toBe("net.alexmiller.courier");
		expect(seen[0]?.headers.get("apns-collapse-id")).toBe("e1");

		const gone = await sendApns(
			cfg,
			target,
			{},
			{
				fetcher: (async () =>
					Response.json({ reason: "Unregistered" }, { status: 410 })) as unknown as typeof fetch,
			},
		);
		expect(gone).toMatchObject({ ok: false, gone: true });
	});
});

describe("P2-7: alert policy and APNs client", () => {
	const authed = (from: string, subject: string, extra: [string, string][] = []) =>
		parsed({
			subject,
			from: [{ name: null, email: from }],
			headers: [
				[
					"Authentication-Results",
					`mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=${from.split("@")[1]}`,
				],
				["From", `<${from}>`],
				...extra,
			],
		});

	it("needs an authenticated From and lets a Sure code beat quiet while muting ordinary mail", async () => {
		await runInDurableObject(namedStub(env, "p27-policy"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const forged = parsed({
				subject: "Security code 2026",
				from: [{ name: null, email: "noreply@bank.example" }],
				headers: [["From", "<noreply@bank.example>"]],
			});
			expect(alertReason(store, forged)).toBeNull();
			expect(alertReason(store, authed("noreply@bank.example", "Your login code is 552211"))).toBe(
				"code",
			);
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{ id: "s1", key: "alerts.senderOverrides", value: { "@bank.example": "quiet" } },
					"c",
				),
			);
			// Sure login codes bypass Mute (Blocked senders still go to Junk before alertReason).
			expect(alertReason(store, authed("noreply@bank.example", "Your login code is 552211"))).toBe(
				"code",
			);
			// Ordinary mail from the muted sender stays quiet.
			expect(
				alertReason(store, authed("noreply@bank.example", "Monthly statement ready"), {
					important: true,
				}),
			).toBeNull();
		});
	});

	it("renews the provider token when the key changes or APNs rejects it", async () => {
		const a = await p8();
		const b = await p8();
		const now = 1_900_000_000_000;
		const t1 = await providerToken({ key: a.pem, keyId: "K1", teamId: "T1" }, now);
		expect(await providerToken({ key: a.pem, keyId: "K1", teamId: "T1" }, now + 1000)).toBe(t1);
		expect(await providerToken({ key: a.pem, keyId: "K1", teamId: "T2" }, now + 1000)).not.toBe(t1);
		const cfg = { key: b.pem, keyId: "K2", teamId: "T1" };
		const t2 = await providerToken(cfg, now);
		const target = {
			deviceToken: "ab".repeat(32),
			bundleId: "net.alexmiller.courier",
			environment: "sandbox" as const,
		};
		const expired = async () =>
			new Response(JSON.stringify({ reason: "ExpiredProviderToken" }), { status: 403 });
		const r = await sendApns(cfg, target, {}, { fetcher: expired as unknown as typeof fetch });
		expect(r).toMatchObject({ ok: false, status: 403, gone: false });
		expect(await providerToken(cfg, now + 1000)).not.toBe(t2);
	});
});

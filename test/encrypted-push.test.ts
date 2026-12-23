// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { deliver, officialTopic, seal } from "../src/push/envelope";
import { publish } from "../src/push/publisher";
import { base64 } from "../src/util/ids";

const text = new TextEncoder();
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const msg = {
	deviceId: "device-id",
	accountId: "team",
	aps: { alert: { title: "Meeting", body: "Synthetic code 123456" } },
};
const relay = { url: "https://relay.example.test/v1/alerts", token: "example-fixture" };
const cfg = { key: "", keyId: "", teamId: "", relay };
const recipient = base64(new Uint8Array(16));
async function pair() {
	const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const raw = (await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer;
	return { publicKey: `${recipient}.${base64(new Uint8Array(raw))}`, secret: keys.privateKey };
}
describe("encrypted notifications", () => {
	it("opens with the device key and a fresh ephemeral key per alert", async () => {
		const { publicKey, secret } = await pair();
		const value = await seal(publicKey, msg);
		expect(JSON.stringify(value)).not.toContain("123456");
		expect(value.ephemeral).not.toBe((await seal(publicKey, msg)).ephemeral);
		const salt = bytes(value.ephemeral);
		const peer = await crypto.subtle.importKey(
			"raw",
			salt,
			{ name: "ECDH", namedCurve: "P-256" },
			false,
			[],
		);
		const bits = await crypto.subtle.deriveBits(
			{ name: "ECDH", public: peer } as SubtleCryptoDeriveKeyAlgorithm,
			secret,
			256,
		);
		const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
		const aes = await crypto.subtle.deriveKey(
			{ name: "HKDF", hash: "SHA-256", salt, info: text.encode("courier-push-v1") },
			material,
			{ name: "AES-GCM", length: 256 },
			false,
			["decrypt"],
		);
		const data = bytes(value.sealed);
		expect((data.length - 28) % 256).toBe(0);
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: data.slice(0, 12) },
			aes,
			data.slice(12),
		);
		expect(JSON.parse(new TextDecoder().decode(plain))).toEqual(msg);
	});

	it("limits authorized installations independently before delivery and fails closed", async () => {
		const tokens = ["first", "second"];
		const keys = await Promise.all(
			tokens.map(async (token) => {
				const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", text.encode(token)));
				return Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
			}),
		);
		const seen: string[] = [];
		const env = {
			PUSH_RELAY_KEYS: keys.join(","),
			APNS_KEY: "fixture",
			APNS_KEY_ID: "fixture",
			APNS_TEAM_ID: "fixture",
			ALERT_LIMIT: {
				limit: async ({ key }: RateLimitOptions) => {
					seen.push(key);
					return { success: key !== keys[0] };
				},
			},
		};
		const req = (token: string) =>
			new Request(relay.url, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: "{}",
			});
		expect((await publish(req("unknown"), env)).status).toBe(403);
		expect(seen).toEqual([]);
		expect((await publish(req("first"), env)).status).toBe(429);
		expect((await publish(req("second"), env)).status).toBe(400);
		expect(seen).toEqual(keys);
		env.ALERT_LIMIT.limit = async () => {
			throw new Error("offline");
		};
		expect((await publish(req("second"), env)).status).toBe(503);
	});

	it("sends only an opaque envelope and enforces publisher credentials, topic and environment", async () => {
		const { publicKey } = await pair();
		const target = {
			deviceToken: "f".repeat(64),
			bundleId: officialTopic,
			environment: "production" as const,
			route: "relay" as const,
			publicKey,
		};
		const digest = await crypto.subtle.digest("SHA-256", text.encode(relay.token));
		const env = {
			PUSH_RELAY_KEYS: Array.from(new Uint8Array(digest), (n) =>
				n.toString(16).padStart(2, "0"),
			).join(""),
			ALERT_LIMIT: { limit: async () => ({ success: true }) },
			APNS_KEY: "fixture",
			APNS_KEY_ID: "fixture",
			APNS_TEAM_ID: "fixture",
		};
		let received = false;
		const send = async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			const body = await req.clone().text();
			for (const value of ["Meeting", "123456", "team", "device-id", "email-thread", "publicKey"])
				expect(body).not.toContain(value);
			expect((await publish(new Request(relay.url, { method: "POST", body }), env)).status).toBe(
				403,
			);
			const invalid = new Request(relay.url, {
				headers: req.headers,
				method: "POST",
				body: JSON.stringify({ ...JSON.parse(body), aps: {} }),
			});
			expect((await publish(invalid, env)).status).toBe(400);
			return publish(req, env, async (_, device, payload) => {
				expect(device.environment).toBe("production");
				expect(device.bundleId).toBe(officialTopic);
				expect(payload).toMatchObject({ aps: { "mutable-content": 1 }, recipient });
				received = true;
				return { ok: true };
			});
		};
		const options = { collapseId: "email-thread", fetcher: send as typeof fetch };
		expect(await deliver(cfg, target, msg, options)).toEqual({ ok: true });
		expect(received).toBe(true);
		await expect(
			deliver(cfg, { ...target, bundleId: "org.example.wrong" }, msg, options),
		).rejects.toThrow();
		await expect(deliver(cfg, { ...target, publicKey: "bad" }, msg, options)).rejects.toThrow();
	});
});

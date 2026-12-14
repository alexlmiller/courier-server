// SPDX-License-Identifier: AGPL-3.0-only
import { base64 } from "../util/ids";
import { type ApnsConfig, type ApnsResult, type ApnsTarget, sendApns } from "./apns";

export const recipientKey = /^[A-Za-z0-9+/]{22}==[.]B[A-Za-z0-9+/]{86}=$/;
const utf8 = new TextEncoder();
export const officialTopic = "net.alexmiller.courier";
function relayPair(url: unknown, token: unknown) {
	if (
		typeof url !== "string" ||
		typeof token !== "string" ||
		!/^[!-~]+$/.test(token) ||
		!URL.canParse(url)
	)
		return;
	const endpoint = new URL(url);
	if (
		endpoint.protocol !== "https:" ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash
	)
		return;
	return { url, token };
}

/** One change replaces both fields. A new endpoint never inherits the previous token. */
export function parseRelay(value: string) {
	try {
		const input = JSON.parse(value);
		const pair = relayPair(input?.url, input?.token);
		if (pair && new URL(pair.url).pathname === "/v1/alerts") return pair;
	} catch {
		// Do not put credential text into errors.
	}
	return;
}

export function relayConfig(env: Env) {
	return env.PUSH_RELAY === undefined
		? relayPair(env.PUSH_RELAY_URL, env.PUSH_RELAY_TOKEN)
		: parseRelay(env.PUSH_RELAY);
}

export function pushRoutes(env: Env) {
	const direct = Boolean(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
	const relay = Boolean(relayConfig(env));
	return { direct, relay, encrypted: true, enabled: direct || relay };
}

export function envelope(recipient: string, ephemeral: string, sealed: string, passive: boolean) {
	return {
		aps: {
			alert: { title: "Courier", body: "Open Courier to see what’s new." },
			"mutable-content": 1,
			...(passive ? { "interruption-level": "passive" } : { sound: "default" }),
		},
		recipient,
		ephemeral,
		sealed,
	};
}

export async function seal(publicKey: string, message: Record<string, unknown>) {
	if (!recipientKey.test(publicKey)) throw Error("Invalid notification key");
	const peer = await crypto.subtle.importKey(
		"raw",
		Uint8Array.from(atob(publicKey.slice(25)), (c) => c.charCodeAt(0)),
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const salt = new Uint8Array(
		(await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
	);
	const bits = await crypto.subtle.deriveBits(
		{ name: "ECDH", public: peer } as SubtleCryptoDeriveKeyAlgorithm,
		pair.privateKey,
		256,
	);
	const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
	const key = await crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt, info: utf8.encode("courier-push-v1") },
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt"],
	);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	// Trailing JSON whitespace keeps the existing wire format. Leave room for the envelope.
	const json = utf8.encode(JSON.stringify(message));
	const padded = new Uint8Array(
		Math.max(json.length, Math.min(2560, Math.ceil(json.length / 256) * 256)),
	);
	padded.set(json);
	padded.fill(32, json.length);
	const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, padded);
	const bytes = new Uint8Array(iv.length + encrypted.byteLength);
	bytes.set(iv);
	bytes.set(new Uint8Array(encrypted), iv.length);
	const passive = (message.aps as Record<string, unknown>)?.["interruption-level"] === "passive";
	const value = envelope(publicKey.slice(0, 24), base64(salt), base64(bytes), passive);
	if (utf8.encode(JSON.stringify(value)).length > 4096) throw Error("Notification too large");
	return value;
}

export async function deliver(
	cfg: ApnsConfig,
	target: ApnsTarget,
	message: Record<string, unknown>,
	opts: { collapseId: string; fetcher?: typeof fetch },
): Promise<ApnsResult> {
	// Only legacy single-mailbox deployments support a plaintext registration.
	if (!cfg.requireEncrypted && !target.publicKey && !target.route) {
		if (!cfg.key) throw Error("Direct delivery disabled");
		return sendApns(cfg, target, message, opts);
	}
	if (!target.publicKey) throw Error("Missing notification key");
	const value = await seal(target.publicKey, message);
	const collapse = base64(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", utf8.encode(value.recipient + ":" + opts.collapseId)),
		),
	);
	if (target.route !== "relay") {
		if (!cfg.key) throw Error("Direct delivery disabled");
		return sendApns(cfg, target, value, { ...opts, collapseId: collapse });
	}
	if (!cfg.relay || target.bundleId !== officialTopic || target.environment !== "production")
		throw Error("Relay unavailable");
	const response = await (opts.fetcher ?? fetch)(cfg.relay.url, {
		method: "POST",
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
		headers: { authorization: "Bearer " + cfg.relay.token, "content-type": "application/json" },
		body: JSON.stringify({
			token: target.deviceToken,
			collapse,
			recipient: value.recipient,
			ephemeral: value.ephemeral,
			sealed: value.sealed,
			passive: "interruption-level" in value.aps,
		}),
	});
	await response.body?.cancel();
	if (response.status === 204) return { ok: true };
	return {
		ok: false,
		status: response.status,
		reason: "Relay rejected notification",
		gone: response.status === 410,
	};
}

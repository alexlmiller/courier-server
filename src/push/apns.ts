// SPDX-License-Identifier: AGPL-3.0-only
// APNs provider API over token auth (ES256 JWT). Apple's docs:
// https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
// Whether a Worker's fetch reaches APNs (HTTP/2 only) is phase 0 spike S3.
import { base64 } from "../util/ids";

export interface ApnsConfig {
	requireEncrypted?: boolean;
	/** The .p8 key's PKCS#8 body (PEM, with or without the armor lines). */
	key: string;
	keyId: string;
	teamId: string;
	relay?: { url: string; token: string };
}

export interface ApnsTarget {
	deviceToken: string;
	route?: "relay" | "direct";
	publicKey?: string;
	bundleId: string;
	environment: "production" | "sandbox";
}

export type ApnsResult =
	| { ok: true }
	| { ok: false; status: number; reason: string; gone: boolean };

const b64url = (bytes: Uint8Array) =>
	base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

let cached: { jwt: string; at: number; id: string } | null = null;
/** Fetch timeout for one push. */
const TIMEOUT_MS = 10_000;

/**
 * Drops the cached provider token after APNs rejected `token`. Only that token: requests run in
 * parallel, so a late rejection of an older token must not drop a newer one. No argument drops
 * whatever is cached.
 */
export function forgetProviderToken(token?: string): void {
	if (token === undefined || cached?.jwt === token) cached = null;
	if (token === undefined) minting = null;
}

/** A token being minted, by key identity: parallel callers on a cold cache share it. */
let minting: { id: string; promise: Promise<string> } | null = null;

/** Provider token. Apple accepts one for up to an hour and rejects refreshes under 20 minutes. */
export async function providerToken(cfg: ApnsConfig, now = Date.now()): Promise<string> {
	// Any change to the key, its id or the team makes a new token.
	const id = `${cfg.teamId}|${cfg.keyId}|${cfg.key}`;
	if (cached && cached.id === id && now - cached.at < 40 * 60_000) return cached.jwt;
	if (minting?.id === id) return minting.promise;
	const promise = mint(cfg, id, now).finally(() => {
		if (minting?.promise === promise) minting = null;
	});
	minting = { id, promise };
	return promise;
}

async function mint(cfg: ApnsConfig, id: string, now: number): Promise<string> {
	const der = Uint8Array.from(
		atob(cfg.key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")),
		(c) => c.charCodeAt(0),
	);
	const key = await crypto.subtle.importKey(
		"pkcs8",
		der,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const unsigned = `${b64urlJson({ alg: "ES256", kid: cfg.keyId })}.${b64urlJson({
		iss: cfg.teamId,
		iat: Math.floor(now / 1000),
	})}`;
	// WebCrypto returns the raw r||s signature that JWS ES256 expects.
	const sig = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		new TextEncoder().encode(unsigned),
	);
	const jwt = `${unsigned}.${b64url(new Uint8Array(sig))}`;
	cached = { jwt, at: now, id };
	return jwt;
}

/** Token errors after which the request is sent once more with a fresh provider token. */
const TOKEN_ERRORS = new Set(["ExpiredProviderToken", "InvalidProviderToken"]);

export async function sendApns(
	cfg: ApnsConfig,
	target: ApnsTarget,
	payload: unknown,
	opts: { collapseId?: string; fetcher?: typeof fetch } = {},
): Promise<ApnsResult> {
	const host =
		target.environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
	for (let attempt = 0; ; attempt++) {
		const jwt = await providerToken(cfg);
		const headers: Record<string, string> = {
			authorization: `bearer ${jwt}`,
			"apns-topic": target.bundleId,
			"apns-push-type": "alert",
			// A passive alert needn't wake the radio (Apple: "Sending notification requests to APNs").
			"apns-priority":
				(payload as { aps?: { "interruption-level"?: string } })?.aps?.["interruption-level"] ===
				"passive"
					? "5"
					: "10",
			"content-type": "application/json",
		};
		if (opts.collapseId) headers["apns-collapse-id"] = opts.collapseId.slice(0, 64);
		const res = await (opts.fetcher ?? fetch)(`https://${host}/3/device/${target.deviceToken}`, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (res.status === 200) {
			await res.body?.cancel();
			return { ok: true };
		}
		const reason = ((await res.json().catch(() => ({}))) as { reason?: string }).reason ?? "";
		if (TOKEN_ERRORS.has(reason)) {
			forgetProviderToken(jwt);
			if (attempt === 0) continue;
		}
		const gone = res.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered";
		return { ok: false, status: res.status, reason, gone };
	}
}

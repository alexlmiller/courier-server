// SPDX-License-Identifier: AGPL-3.0-only
// Passkeys (WebAuthn Level 3, https://www.w3.org/TR/webauthn-3/) that approve sign-ins on the
// consent page. Registration happens only on the admin page behind Cloudflare Access, so it asks
// for no attestation: the browser's getPublicKey() and getAuthenticatorData() are enough, and no
// CBOR is parsed. Every ceremony requires user verification. Runs inside AccountDO (single writer).
import type { Store } from "./account/store";

/** COSE algorithms accepted: ES256, EdDSA (Ed25519), RS256. */
export const PASSKEY_ALGS = [-7, -8, -257] as const;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 20;
/** Most outstanding challenges per purpose. */
export const MAX_CHALLENGES = 100;
/** Most base64url characters in one WebAuthn field (16 KiB of data). */
const MAX_FIELD_CHARS = 21_848;
/** WebAuthn credential ids are 1 to 1023 bytes (WebAuthn section 6.5.1). */
const MAX_CREDENTIAL_ID_BYTES = 1023;

/** `authorize` approves a consent request; `agent-key` approves creating one agent key. */
export type ChallengePurpose =
	| "register"
	| "authorize"
	| "agent-key"
	| "passkey-change"
	| "mail-settings";

/** The relying party: `id` is PUBLIC_ORIGIN's host, `origin` is PUBLIC_ORIGIN. */
export interface RelyingParty {
	id: string;
	origin: string;
}

/** What the browser sends after navigator.credentials.create(). Binary fields are base64url. */
export interface RegistrationInput {
	id: string;
	clientDataJSON: string;
	authenticatorData: string;
	/** SubjectPublicKeyInfo (response.getPublicKey()). */
	publicKey: string;
	alg: number;
	name: string;
}

/** What the browser sends after navigator.credentials.get(). Binary fields are base64url. */
export interface AssertionInput {
	id: string;
	clientDataJSON: string;
	authenticatorData: string;
	signature: string;
}

export interface PasskeyInfo {
	id: string;
	name: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export class PasskeyError extends Error {}

export function b64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: unknown, max = MAX_FIELD_CHARS): Uint8Array {
	if (typeof s !== "string" || s.length > max || s.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(s))
		throw new PasskeyError("bad base64url");
	const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Hex SHA-256 of a consent handle: what a sign-in challenge is bound to. */
export async function consentDigest(handle: string): Promise<string> {
	return [...(await sha256(new TextEncoder().encode(handle)))]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * A new one-time challenge, valid for five minutes. An `authorize` challenge carries the digest
 * of its consent handle (consentDigest). GET /authorize is public, so at most MAX_CHALLENGES are
 * kept per purpose: the oldest are dropped, and consent pages can't push out the admin page's
 * registration challenges.
 */
export function newChallenge(
	store: Store,
	purpose: ChallengePurpose,
	consent: string | null = null,
): string {
	if (purpose !== "register" && !consent) throw new PasskeyError("no consent request");
	const challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const now = Date.now();
	store.tx(() => {
		store.run("DELETE FROM webauthn_challenge WHERE expires_at < ?", now);
		store.run(
			"INSERT INTO webauthn_challenge (challenge, purpose, expires_at, consent) VALUES (?, ?, ?, ?)",
			challenge,
			purpose,
			now + CHALLENGE_TTL_MS,
			consent,
		);
		store.run(
			`DELETE FROM webauthn_challenge WHERE rowid IN
			 (SELECT rowid FROM webauthn_challenge WHERE purpose = ?
			  ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
			purpose,
			MAX_CHALLENGES,
		);
	});
	return challenge;
}

/**
 * Consumes a challenge; false if it doesn't exist, expired, was issued for another purpose, or
 * (for `authorize`) for another consent request.
 */
function takeChallenge(
	store: Store,
	challenge: string,
	purpose: ChallengePurpose,
	consent: string | null,
): boolean {
	return store.tx(() => {
		const row = store.one<{
			purpose: string;
			expires_at: number;
			consent: string | null;
		}>(
			"SELECT purpose, expires_at, consent FROM webauthn_challenge WHERE challenge = ?",
			challenge,
		);
		if (!row) return false;
		store.run("DELETE FROM webauthn_challenge WHERE challenge = ?", challenge);
		return (
			row.purpose === purpose && row.expires_at >= Date.now() && (row.consent ?? null) === consent
		);
	});
}

/** Checks clientDataJSON (type, origin, a fresh challenge) and returns its raw bytes. */
function checkClientData(
	store: Store,
	rp: RelyingParty,
	encoded: string,
	type: "webauthn.create" | "webauthn.get",
	purpose: ChallengePurpose,
	consent: string | null,
): Uint8Array {
	const raw = fromB64url(encoded);
	let data: {
		type?: unknown;
		challenge?: unknown;
		origin?: unknown;
		crossOrigin?: unknown;
	};
	try {
		data = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		throw new PasskeyError("bad clientDataJSON");
	}
	if (data.type !== type) throw new PasskeyError("wrong ceremony type");
	if (data.origin !== rp.origin) throw new PasskeyError("wrong origin");
	if (data.crossOrigin === true) throw new PasskeyError("cross-origin ceremony");
	if (typeof data.challenge !== "string" || !takeChallenge(store, data.challenge, purpose, consent))
		throw new PasskeyError("unknown or expired challenge");
	return raw;
}

interface AuthData {
	signCount: number;
	credentialId: Uint8Array | null;
}

/** Checks the RP id hash and the user-present and user-verified flags (WebAuthn section 6.1). */
async function checkAuthData(rp: RelyingParty, data: Uint8Array): Promise<AuthData> {
	if (data.length < 37) throw new PasskeyError("authenticator data too short");
	if (!equal(data.subarray(0, 32), await sha256(new TextEncoder().encode(rp.id))))
		throw new PasskeyError("wrong relying party");
	const flags = data[32] ?? 0;
	if (!(flags & 0x01)) throw new PasskeyError("user not present");
	if (!(flags & 0x04)) throw new PasskeyError("user not verified");
	const signCount = new DataView(data.buffer, data.byteOffset + 33, 4).getUint32(0);
	let credentialId: Uint8Array | null = null;
	if (flags & 0x40) {
		// Attested credential data: AAGUID (16), id length (2), id.
		if (data.length < 55) throw new PasskeyError("attested data too short");
		const len = new DataView(data.buffer, data.byteOffset + 53, 2).getUint16(0);
		if (len === 0 || len > MAX_CREDENTIAL_ID_BYTES) throw new PasskeyError("bad credential id");
		if (data.length < 55 + len) throw new PasskeyError("attested data too short");
		credentialId = data.subarray(55, 55 + len);
	}
	return { signCount, credentialId };
}

function importParams(alg: number): Parameters<SubtleCrypto["importKey"]>[2] {
	if (alg === -7) return { name: "ECDSA", namedCurve: "P-256" };
	if (alg === -8) return { name: "Ed25519" };
	if (alg === -257) return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
	throw new PasskeyError("unsupported algorithm");
}

/** An ECDSA signature from DER (SEQUENCE of two INTEGERs) to the raw r||s WebCrypto expects. */
export function derToRaw(der: Uint8Array, size = 32): Uint8Array {
	let i = 0;
	const byte = () => {
		const b = der[i++];
		if (b === undefined) throw new PasskeyError("bad signature");
		return b;
	};
	if (byte() !== 0x30) throw new PasskeyError("bad signature");
	let len = byte();
	if (len & 0x80) {
		// Long form: 1 or 2 length bytes (an ES256 signature is at most 72 bytes).
		const count = len & 0x7f;
		if (count < 1 || count > 2) throw new PasskeyError("bad signature");
		len = 0;
		for (let k = 0; k < count; k++) len = (len << 8) | byte();
	}
	if (len !== der.length - i) throw new PasskeyError("bad signature");
	const out = new Uint8Array(size * 2);
	for (const half of [0, 1]) {
		if (byte() !== 0x02) throw new PasskeyError("bad signature");
		const n = byte();
		// INTEGER lengths here are short form and never zero.
		if (n === 0 || n & 0x80) throw new PasskeyError("bad signature");
		let int = der.subarray(i, i + n);
		i += n;
		if (int.length !== n) throw new PasskeyError("bad signature");
		while (int.length > size && int[0] === 0) int = int.subarray(1);
		if (int.length > size) throw new PasskeyError("bad signature");
		out.set(int, half * size + size - int.length);
	}
	if (i !== der.length) throw new PasskeyError("bad signature");
	return out;
}

/** Stores a new passkey after checking the registration ceremony. */
export async function registerPasskey(
	store: Store,
	rp: RelyingParty,
	input: RegistrationInput,
	approvedBy?: string,
): Promise<PasskeyInfo> {
	const name =
		String(input.name ?? "")
			.slice(0, 256)
			.trim()
			.slice(0, 64) || "Passkey";
	if (typeof input.id !== "string" || input.id.length > 1366)
		throw new PasskeyError("bad credential id");
	checkClientData(store, rp, input.clientDataJSON, "webauthn.create", "register", null);
	const auth = await checkAuthData(rp, fromB64url(input.authenticatorData));
	if (!auth.credentialId || b64url(auth.credentialId) !== input.id)
		throw new PasskeyError("credential id doesn't match the authenticator data");
	if (!(PASSKEY_ALGS as readonly number[]).includes(input.alg))
		throw new PasskeyError("unsupported algorithm");
	const spki = fromB64url(input.publicKey);
	try {
		await crypto.subtle.importKey("spki", spki, importParams(input.alg), false, ["verify"]);
	} catch {
		throw new PasskeyError("bad public key");
	}
	const now = Date.now();
	return store.tx(() => {
		const n = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM passkey")?.n ?? 0;
		// A pending first registration must not become a second one during WebCrypto awaits.
		if (approvedBy ? !store.one("SELECT 1 AS x FROM passkey WHERE id = ?", approvedBy) : n > 0)
			throw new PasskeyError("Confirm with an existing passkey first");
		if (n >= MAX_PASSKEYS) throw new PasskeyError(`at most ${MAX_PASSKEYS} passkeys`);
		if (store.one("SELECT 1 AS x FROM passkey WHERE id = ?", input.id))
			throw new PasskeyError("passkey already registered");
		store.run(
			"INSERT INTO passkey (id, public_key, alg, sign_count, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			input.id,
			input.publicKey,
			input.alg,
			auth.signCount,
			name,
			now,
		);
		return {
			id: input.id,
			name,
			createdAt: new Date(now).toISOString(),
			lastUsedAt: null,
		};
	});
}

/**
 * Checks an assertion against a stored passkey, for the consent request whose handle digest
 * (consentDigest) the challenge was issued with. Returns the passkey's name.
 */
export async function verifyPasskey(
	store: Store,
	rp: RelyingParty,
	input: AssertionInput,
	consent: string,
	purpose: "authorize" | "agent-key" | "passkey-change" | "mail-settings" = "authorize",
): Promise<string> {
	if (typeof input.id !== "string" || input.id.length > 1366)
		throw new PasskeyError("bad credential id");
	const id = input.id;
	const key = store.one<{ public_key: string; alg: number; name: string }>(
		"SELECT public_key, alg, name FROM passkey WHERE id = ?",
		id,
	);
	// The challenge is consumed even when the passkey is unknown, so it can't be retried.
	const clientData = checkClientData(
		store,
		rp,
		input.clientDataJSON,
		"webauthn.get",
		purpose,
		consent,
	);
	if (!key) throw new PasskeyError("unknown passkey");
	const authData = fromB64url(input.authenticatorData);
	const auth = await checkAuthData(rp, authData);
	const signed = new Uint8Array(authData.length + 32);
	signed.set(authData);
	signed.set(await sha256(clientData), authData.length);
	let signature = fromB64url(input.signature);
	if (key.alg === -7) signature = derToRaw(signature);
	const params = importParams(key.alg);
	const pub = await crypto.subtle.importKey("spki", fromB64url(key.public_key), params, false, [
		"verify",
	]);
	const verifyParams = key.alg === -7 ? { name: "ECDSA", hash: "SHA-256" } : params;
	if (!(await crypto.subtle.verify(verifyParams, pub, signature, signed)))
		throw new PasskeyError("bad signature");
	// Re-read after the awaits: the passkey may have been deleted, or another assertion may have
	// moved its counter on in the meantime.
	return store.tx(() => {
		const now = store.one<{ sign_count: number; public_key: string }>(
			"SELECT sign_count, public_key FROM passkey WHERE id = ?",
			id,
		);
		if (!now || now.public_key !== key.public_key) throw new PasskeyError("unknown passkey");
		// A counter that doesn't increase means a cloned authenticator; synced passkeys report 0.
		if ((auth.signCount !== 0 || now.sign_count !== 0) && auth.signCount <= now.sign_count)
			throw new PasskeyError("signature counter went backwards");
		const changed = store.all(
			"UPDATE passkey SET sign_count = ?, last_used_at = ? WHERE id = ? AND sign_count = ? RETURNING id",
			auth.signCount,
			Date.now(),
			id,
			now.sign_count,
		);
		if (changed.length !== 1) throw new PasskeyError("passkey changed during the check");
		return key.name;
	});
}

export function listPasskeys(store: Store): PasskeyInfo[] {
	return store
		.all<{
			id: string;
			name: string;
			created_at: number;
			last_used_at: number | null;
		}>("SELECT id, name, created_at, last_used_at FROM passkey ORDER BY created_at")
		.map((r) => ({
			id: r.id,
			name: r.name,
			createdAt: new Date(r.created_at).toISOString(),
			lastUsedAt: r.last_used_at === null ? null : new Date(r.last_used_at).toISOString(),
		}));
}

export function deletePasskey(store: Store, id: string): boolean {
	return store.tx(() => {
		const found = !!store.one("SELECT 1 AS x FROM passkey WHERE id = ?", id);
		if (!found) return false;
		const remaining = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM passkey")?.n ?? 0;
		if (remaining <= 1) throw new PasskeyError("Add another passkey before removing this one");
		store.run("DELETE FROM passkey WHERE id = ?", id);
		return true;
	});
}

// SPDX-License-Identifier: AGPL-3.0-only
// Cloudflare Access per-device Service Token auto-provisioning, revocation, and P-256 ECDH
// ephemeral sealing for `/enroll` (zero 1Password / zero plaintext URL secrets).

const ENROLL_HKDF_SALT = new TextEncoder().encode("courier-access-enroll-v1");
const CF_API = "https://api.cloudflare.com/client/v4";

export interface ProvisionEnv {
	CF_ACCOUNT_ID?: string;
	CF_ACCESS_DEVICE_POLICY_ID?: string;
	CF_ACCESS_PROVISION_TOKEN?: string;
	/** Reusable non_identity policy on the MCP Access app that holds agent keys. */
	CF_ACCESS_AGENT_POLICY_ID?: string;
	/** The MCP Access application, for signing out every sign-in agent. */
	CF_ACCESS_MCP_APP_ID?: string;
}

export interface MintedServiceToken {
	tokenId: string;
	clientId: string;
	clientSecret: string;
}

export interface SealedEnrollPayload {
	code: string;
	oauthClientId: string;
	tokenEndpoint: string;
	accessClientId?: string;
	accessClientSecret?: string;
}

export const officialAppID = "net.alexmiller.courier";

export function selfBuildIDs(schemes?: string): string[] {
	return [
		...new Set(
			(schemes ?? "")
				.split(",")
				.filter(
					(id) =>
						id !== officialAppID &&
						id.length <= 130 &&
						/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(id),
				),
		),
	];
}

export function canProvisionAccess(env: ProvisionEnv): boolean {
	return !!(
		String(env.CF_ACCOUNT_ID ?? "").trim() &&
		String(env.CF_ACCESS_DEVICE_POLICY_ID ?? "").trim() &&
		String(env.CF_ACCESS_PROVISION_TOKEN ?? "").trim()
	);
}

export function b64urlEncode(bytes: Uint8Array): string {
	let bin = "";
	for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i] as number);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str: string): Uint8Array | null {
	if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
	try {
		const padded =
			str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
		const bin = atob(padded);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

/** Validates an uncompressed 65-byte P-256 raw public key (`0x04 || X(32) || Y(32)`). */
export function isValidP256RawPublicKey(b64url: string): boolean {
	const raw = b64urlDecode(b64url);
	return !!raw && raw.length === 65 && raw[0] === 0x04;
}

async function deriveEnrollAesKey(
	sharedBits: ArrayBuffer,
	state: string,
	usage: ("encrypt" | "decrypt")[],
): Promise<CryptoKey> {
	const base = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: ENROLL_HKDF_SALT,
			info: new TextEncoder().encode(state),
		},
		base,
		{ name: "AES-GCM", length: 256 },
		false,
		usage,
	);
}

/**
 * Seals `payload` to the device's ephemeral uncompressed P-256 public key using
 * P-256 ECDH + HKDF-SHA256 (salt="courier-access-enroll-v1", info=state) + AES-256-GCM.
 * Wire format (base64url): `serverPub(65) || nonce(12) || ciphertext+tag`.
 */
export async function sealEnrollPayload(
	devicePubB64Url: string,
	payload: SealedEnrollPayload,
	state: string,
): Promise<string> {
	const devicePubBytes = b64urlDecode(devicePubB64Url);
	if (devicePubBytes?.length !== 65 || devicePubBytes[0] !== 0x04) {
		throw new Error("invalid P-256 public key");
	}
	const devicePub = await crypto.subtle.importKey(
		"raw",
		devicePubBytes,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const serverPair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const serverPubRaw = new Uint8Array(
		(await crypto.subtle.exportKey("raw", serverPair.publicKey)) as ArrayBuffer,
	);
	const shared = await crypto.subtle.deriveBits(
		{ name: "ECDH", public: devicePub } as SubtleCryptoDeriveKeyAlgorithm,
		serverPair.privateKey,
		256,
	);
	const aesKey = await deriveEnrollAesKey(shared, state, ["encrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = new TextEncoder().encode(JSON.stringify(payload));
	const ct = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(state) },
			aesKey,
			plain,
		),
	);
	const out = new Uint8Array(serverPubRaw.length + iv.length + ct.length);
	out.set(serverPubRaw, 0);
	out.set(iv, serverPubRaw.length);
	out.set(ct, serverPubRaw.length + iv.length);
	return b64urlEncode(out);
}

/** Inverse of `sealEnrollPayload` (used in tests to verify exact interoperability). */
export async function unsealEnrollPayload(
	sealedB64Url: string,
	devicePrivateKey: CryptoKey,
	state: string,
): Promise<SealedEnrollPayload> {
	const bytes = b64urlDecode(sealedB64Url);
	if (!bytes || bytes.length < 65 + 12 + 16 || bytes[0] !== 0x04) {
		throw new Error("invalid sealed payload");
	}
	const serverPubRaw = bytes.slice(0, 65);
	const iv = bytes.slice(65, 77);
	const ct = bytes.slice(77);
	const serverPub = await crypto.subtle.importKey(
		"raw",
		serverPubRaw,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const shared = await crypto.subtle.deriveBits(
		{ name: "ECDH", public: serverPub } as SubtleCryptoDeriveKeyAlgorithm,
		devicePrivateKey,
		256,
	);
	const aesKey = await deriveEnrollAesKey(shared, state, ["decrypt"]);
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(state) },
		aesKey,
		ct,
	);
	return JSON.parse(new TextDecoder().decode(plain)) as SealedEnrollPayload;
}

type FetchLike = typeof fetch;

async function cfApi<T>(
	env: ProvisionEnv,
	path: string,
	init: RequestInit = {},
	fetchFn: FetchLike = fetch,
): Promise<T> {
	const token = String(env.CF_ACCESS_PROVISION_TOKEN ?? "").trim();
	const res = await fetchFn(`${CF_API}${path}`, {
		...init,
		redirect: "manual",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			...(init.headers as Record<string, string> | undefined),
		},
	});
	const body = (await res.json().catch(() => null)) as {
		success?: boolean;
		result?: T;
		errors?: { code?: number; message?: string }[];
	} | null;
	if (!res.ok || !body?.success) {
		const msg = body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
		throw new Error(`Cloudflare Access API ${path}: ${msg}`);
	}
	return body.result as T;
}

/** True when agent keys can be minted: the provisioning token and the agent policy are set. */
export function canProvisionAgentKeys(env: ProvisionEnv): boolean {
	return !!(
		String(env.CF_ACCOUNT_ID ?? "").trim() &&
		String(env.CF_ACCESS_AGENT_POLICY_ID ?? "").trim() &&
		String(env.CF_ACCESS_PROVISION_TOKEN ?? "").trim()
	);
}

/** True when sign-in agents can be signed out: the provisioning token and the MCP app are set. */
export function canRevokeMcpSessions(env: ProvisionEnv): boolean {
	return !!(
		String(env.CF_ACCOUNT_ID ?? "").trim() &&
		String(env.CF_ACCESS_MCP_APP_ID ?? "").trim() &&
		String(env.CF_ACCESS_PROVISION_TOKEN ?? "").trim()
	);
}

function sanitizeTokenName(deviceName: string, prefix = "courier", fallback = "device"): string {
	const slug = deviceName
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 28);
	const rand = b64urlEncode(crypto.getRandomValues(new Uint8Array(4))).toLowerCase();
	return `${prefix}-${slug || fallback}-${rand}`;
}

/** Mints a per-device Cloudflare Access Service Token and adds it to the dedicated device policy. */
export function mintAndAttachDeviceToken(
	env: ProvisionEnv,
	deviceName: string,
	fetchFn: FetchLike = fetch,
): Promise<MintedServiceToken> {
	return mintAndAttach(
		env,
		String(env.CF_ACCESS_DEVICE_POLICY_ID ?? "").trim(),
		sanitizeTokenName(deviceName),
		fetchFn,
	);
}

/** Mints an agent key: a Service Token in the MCP app's agent policy (docs/run.md). */
export function mintAgentToken(
	env: ProvisionEnv,
	agentName: string,
	fetchFn: FetchLike = fetch,
): Promise<MintedServiceToken> {
	return mintAndAttach(
		env,
		String(env.CF_ACCESS_AGENT_POLICY_ID ?? "").trim(),
		sanitizeTokenName(agentName, "mail-agent", "agent"),
		fetchFn,
	);
}

async function mintAndAttach(
	env: ProvisionEnv,
	policyId: string,
	tokenName: string,
	fetchFn: FetchLike,
): Promise<MintedServiceToken> {
	const accountId = String(env.CF_ACCOUNT_ID ?? "").trim();
	if (!accountId || !policyId || !String(env.CF_ACCESS_PROVISION_TOKEN ?? "").trim()) {
		throw new Error("Access service-token provisioning is not configured");
	}
	const created = await cfApi<{
		id: string;
		client_id: string;
		client_secret: string;
	}>(
		env,
		`/accounts/${accountId}/access/service_tokens`,
		{
			method: "POST",
			body: JSON.stringify({
				name: tokenName,
				duration: "forever",
			}),
		},
		fetchFn,
	);
	try {
		await updatePolicy(
			env,
			policyId,
			(include) => {
				if (include.some((r) => r.service_token?.token_id === created.id)) return include;
				return [...include, { service_token: { token_id: created.id } }];
			},
			fetchFn,
		);
	} catch (err) {
		// Avoid leaving an unattached orphan Service Token behind.
		await cfApi(
			env,
			`/accounts/${accountId}/access/service_tokens/${created.id}`,
			{ method: "DELETE" },
			fetchFn,
		).catch(() => {});
		throw err;
	}
	return {
		tokenId: created.id,
		clientId: created.client_id,
		clientSecret: created.client_secret,
	};
}

type PolicyRule = { service_token?: { token_id?: string }; [key: string]: unknown };
interface ReusablePolicy {
	id: string;
	name: string;
	decision: string;
	include?: PolicyRule[];
	exclude?: PolicyRule[];
	require?: PolicyRule[];
	session_duration?: string;
}

async function updatePolicy(
	env: ProvisionEnv,
	policyId: string,
	mutateInclude: (current: PolicyRule[]) => PolicyRule[],
	fetchFn: FetchLike = fetch,
): Promise<void> {
	const accountId = String(env.CF_ACCOUNT_ID ?? "").trim();
	const policy = await cfApi<ReusablePolicy>(
		env,
		`/accounts/${accountId}/access/policies/${policyId}`,
		{ method: "GET" },
		fetchFn,
	);
	const current = Array.isArray(policy.include) ? policy.include : [];
	const next = mutateInclude(current);
	// Cloudflare Access requires at least one include rule on a policy; if removing the last rule,
	// skip the policy PUT because deleting the Service Token itself immediately revokes it.
	if (next.length === 0) return;
	await cfApi(
		env,
		`/accounts/${accountId}/access/policies/${policyId}`,
		{
			method: "PUT",
			body: JSON.stringify({
				name: policy.name,
				decision: policy.decision,
				include: next,
				exclude: policy.exclude ?? [],
				require: policy.require ?? [],
				...(policy.session_duration ? { session_duration: policy.session_duration } : {}),
			}),
		},
		fetchFn,
	);
}

/** Removes `tokenId` from the reusable device policy and deletes the Service Token in Cloudflare. */
export async function revokeDeviceServiceToken(
	env: ProvisionEnv,
	tokenId: string,
	fetchFn: FetchLike = fetch,
): Promise<void> {
	if (!tokenId || !canProvisionAccess(env)) return;
	await detachAndDelete(env, String(env.CF_ACCESS_DEVICE_POLICY_ID ?? "").trim(), tokenId, fetchFn);
}

/**
 * Removes an agent key's Service Token from the agent policy and deletes it. Unlike a device's,
 * a failed delete throws: the admin page shows it, and the Worker refuses the key regardless.
 */
export async function revokeAgentToken(
	env: ProvisionEnv,
	tokenId: string,
	fetchFn: FetchLike = fetch,
): Promise<void> {
	if (!tokenId || !canProvisionAgentKeys(env)) return;
	const accountId = String(env.CF_ACCOUNT_ID ?? "").trim();
	await updatePolicy(
		env,
		String(env.CF_ACCESS_AGENT_POLICY_ID ?? "").trim(),
		(include) => include.filter((r) => r.service_token?.token_id !== tokenId),
		fetchFn,
	).catch((e) => console.warn("access policy cleanup failed:", (e as Error).message));
	await cfApi(
		env,
		`/accounts/${accountId}/access/service_tokens/${tokenId}`,
		{ method: "DELETE" },
		fetchFn,
	);
}

/**
 * Revokes every Access token issued for the MCP application, which signs out every agent that
 * connected with Managed OAuth (Claude, ChatGPT). Agent keys are unaffected.
 * https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/ ("Revoke
 * application tokens", checked 2026-12-09).
 */
export async function revokeMcpSessions(
	env: ProvisionEnv,
	fetchFn: FetchLike = fetch,
): Promise<void> {
	if (!canRevokeMcpSessions(env)) throw new Error("CF_ACCESS_MCP_APP_ID is not set");
	const accountId = String(env.CF_ACCOUNT_ID ?? "").trim();
	const appId = String(env.CF_ACCESS_MCP_APP_ID ?? "").trim();
	await cfApi(
		env,
		`/accounts/${accountId}/access/apps/${appId}/revoke_tokens`,
		{ method: "POST" },
		fetchFn,
	);
}

async function detachAndDelete(
	env: ProvisionEnv,
	policyId: string,
	tokenId: string,
	fetchFn: FetchLike,
): Promise<void> {
	const accountId = String(env.CF_ACCOUNT_ID ?? "").trim();
	await updatePolicy(
		env,
		policyId,
		(include) => include.filter((r) => r.service_token?.token_id !== tokenId),
		fetchFn,
	).catch((e) => console.warn("access policy cleanup failed:", (e as Error).message));
	await cfApi(
		env,
		`/accounts/${accountId}/access/service_tokens/${tokenId}`,
		{ method: "DELETE" },
		fetchFn,
	).catch((e) => console.warn("access service token delete failed:", (e as Error).message));
}

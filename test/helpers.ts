// Test doubles for a passkey authenticator and Cloudflare Access.
import { env, runInDurableObject } from "cloudflare:test";
import { primeAccessKeys } from "../src/access";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { b64url, newChallenge } from "../src/passkeys";

export const ORIGIN = "https://mail.test";
const RP_ID = "mail.test";

async function sha256(data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

/** r||s to DER, as authenticators send ECDSA signatures. */
function rawToDer(raw: Uint8Array): Uint8Array {
	const int = (b: Uint8Array) => {
		let i = 0;
		while (i < b.length - 1 && b[i] === 0) i++;
		const v = b.subarray(i);
		return (v[0] ?? 0) & 0x80 ? [0x02, v.length + 1, 0, ...v] : [0x02, v.length, ...v];
	};
	const body = [...int(raw.subarray(0, 32)), ...int(raw.subarray(32))];
	return new Uint8Array([0x30, body.length, ...body]);
}

/** A platform authenticator with one ES256 passkey. */
export async function authenticator(rpId = RP_ID, origin = ORIGIN) {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const credId = crypto.getRandomValues(new Uint8Array(16));
	const id = b64url(credId);
	let counter = 0;
	const authData = async (flags: number, attested: boolean) => {
		const head = new Uint8Array(37);
		head.set(await sha256(new TextEncoder().encode(rpId)));
		head[32] = flags;
		new DataView(head.buffer).setUint32(33, counter);
		if (!attested) return head;
		const out = new Uint8Array(37 + 18 + credId.length);
		out.set(head);
		new DataView(out.buffer).setUint16(53, credId.length);
		out.set(credId, 55);
		return out;
	};
	const clientData = (type: string, challenge: string) =>
		new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
	return {
		id,
		async register(challenge: string, name = "Test key") {
			const spki = new Uint8Array(
				(await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
			);
			return {
				id,
				clientDataJSON: b64url(clientData("webauthn.create", challenge)),
				authenticatorData: b64url(await authData(0x45, true)),
				publicKey: b64url(spki),
				alg: -7,
				name,
			};
		},
		async assert(challenge: string, flags = 0x05) {
			counter++;
			const data = await authData(flags, false);
			const cd = clientData("webauthn.get", challenge);
			const signed = new Uint8Array([...data, ...(await sha256(cd))]);
			const sig = new Uint8Array(
				await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signed),
			);
			return {
				id,
				clientDataJSON: b64url(cd),
				authenticatorData: b64url(data),
				signature: b64url(rawToDer(sig)),
			};
		},
	};
}

export type Authenticator = Awaited<ReturnType<typeof authenticator>>;

/** Registers a passkey on an account object directly (the admin page does this in production). */
export async function addPasskey(object = "alex"): Promise<Authenticator> {
	const a = await authenticator();
	const challenge = await runInDurableObject(namedStub(env, object), (_i, state) =>
		newChallenge(new Store(state.storage, "alex"), "register"),
	);
	await namedStub(env, object).passkeyRegister(await a.register(challenge));
	return a;
}

const TEAM = "test.cloudflareaccess.com";
let signer: CryptoKey | null = null;

/** Headers that carry a valid Access JWT for the test application (vitest.config.ts). */
export async function accessHeaders(
	claims: Record<string, unknown> = {},
): Promise<Record<string, string>> {
	if (!signer) {
		const pair = (await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
		primeAccessKeys(TEAM, [{ ...jwk, kid: "k1" }], 3_600_000);
		signer = pair.privateKey;
	}
	const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
	const now = Math.floor(Date.now() / 1000);
	const body = `${enc({ alg: "RS256", kid: "k1" })}.${enc({
		aud: ["test-aud"],
		iss: `https://${TEAM}`,
		exp: now + 300,
		iat: now,
		email: "owner@example.com",
		...claims,
	})}`;
	const sig = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(body)),
	);
	return { "cf-access-jwt-assertion": `${body}.${b64url(sig)}` };
}

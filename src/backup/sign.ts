// SPDX-License-Identifier: AGPL-3.0-only
// Backup signatures: with BACKUP_HMAC_KEY set, every journal file
// and checkpoint manifest carries `hmac` in its R2 custom metadata, an HMAC-SHA256 over its key
// and bytes. The manifest names every data file's SHA-256, so it covers them too. With the key set,
// replay and restore refuse an unsigned or mismatched object, except unsigned objects at or below
// the signed watermark the live object writes when it first signs (`HMAC_SINCE_KEY`).

const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
	let k = keys.get(secret);
	if (!k) {
		k = crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign", "verify"],
		);
		keys.set(secret, k);
	}
	return k;
}

/** The signed message: the object key binds the bytes to their place (epoch, ids, account). */
function message(objectKey: string, bytes: Uint8Array): Uint8Array {
	const head = new TextEncoder().encode(`${objectKey}\n`);
	const out = new Uint8Array(head.length + bytes.length);
	out.set(head);
	out.set(bytes, head.length);
	return out;
}

function hex(buf: ArrayBuffer): string {
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Custom metadata to add to the object: `{hmac}`, or nothing when no key is set. */
export async function sign(
	secret: string | undefined,
	objectKey: string,
	bytes: Uint8Array,
): Promise<{ hmac?: string }> {
	if (!secret) return {};
	return {
		hmac: hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), message(objectKey, bytes))),
	};
}

/**
 * Throws unless the object is signed with `secret`. Does nothing when no key is set. An unsigned
 * object passes when `unsignedOk` resolves true (it is below the signing watermark).
 */
export async function verify(
	secret: string | undefined,
	objectKey: string,
	bytes: Uint8Array,
	meta: Record<string, string> | undefined,
	unsignedOk?: () => Promise<boolean>,
): Promise<void> {
	if (!secret) return;
	const mac = meta?.hmac;
	if (!mac && unsignedOk && (await unsignedOk())) return;
	if (!mac) throw new Error(`${objectKey} is not signed and BACKUP_HMAC_KEY is set`);
	const raw = mac.match(/^[0-9a-f]{64}$/)
		? mac.match(/../g)?.map((h) => Number.parseInt(h, 16))
		: null;
	const ok =
		!!raw &&
		(await crypto.subtle.verify(
			"HMAC",
			await hmacKey(secret),
			new Uint8Array(raw),
			message(objectKey, bytes),
		));
	if (!ok) throw new Error(`${objectKey} signature mismatch`);
}

/**
 * The signing cutover: journal files and checkpoints of `epoch` up to `journalId` were written
 * before BACKUP_HMAC_KEY was set and may be unsigned. Written once, signed, by the live object
 * before it ships its first signed file.
 */
export const HMAC_SINCE_KEY = "backup/hmac-since.json";

export interface HmacSince {
	epoch: string;
	journalId: number;
}

/** The signed cutover record, or null when there is none. Throws when it is present but forged. */
export async function hmacSince(
	bucket: R2Bucket,
	secret: string | undefined,
): Promise<HmacSince | null> {
	if (!secret) return null;
	const obj = await bucket.get(HMAC_SINCE_KEY);
	if (!obj) return null;
	const bytes = new Uint8Array(await obj.arrayBuffer());
	await verify(secret, HMAC_SINCE_KEY, bytes, obj.customMetadata);
	const w = JSON.parse(new TextDecoder().decode(bytes)) as Partial<HmacSince>;
	if (typeof w.epoch !== "string" || !Number.isSafeInteger(w.journalId))
		throw new Error(`${HMAC_SINCE_KEY} is malformed`);
	return { epoch: w.epoch, journalId: w.journalId as number };
}

/**
 * A `verify()` callback for an object of `epoch` that ends at journal id `id`: true when the
 * cutover record covers it. The record is read at most once per `memo`.
 */
export function belowCutover(
	bucket: R2Bucket,
	secret: string | undefined,
	epoch: string,
	id: number,
	memo: { since?: Promise<HmacSince | null> },
): () => Promise<boolean> {
	return async () => {
		memo.since ??= hmacSince(bucket, secret);
		const w = await memo.since;
		return !!w && w.epoch === epoch && id <= w.journalId;
	};
}

/**
 * Live object, with the key set: records the cutover at `shipped` (everything shipped so far may
 * be unsigned) unless a record exists. Never overwritten, so an earlier epoch's cutover stands.
 */
export async function recordCutover(
	bucket: R2Bucket,
	secret: string,
	epoch: string,
	shipped: number,
): Promise<void> {
	if (await bucket.head(HMAC_SINCE_KEY)) return;
	const bytes = new TextEncoder().encode(JSON.stringify({ epoch, journalId: shipped }));
	await bucket.put(HMAC_SINCE_KEY, bytes, {
		httpMetadata: { contentType: "application/json" },
		customMetadata: await sign(secret, HMAC_SINCE_KEY, bytes),
	});
}

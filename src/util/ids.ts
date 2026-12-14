// SPDX-License-Identifier: AGPL-3.0-only
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID: 48-bit millisecond time plus 80 random bits, sortable by time. */
export function ulid(now = Date.now()): string {
	let time = "";
	// 48 bits of milliseconds; NaN or an infinite time would spell "undefined" into the id.
	let t = Number.isFinite(now) ? Math.min(Math.max(0, Math.floor(now)), 2 ** 48 - 1) : Date.now();
	for (let i = 0; i < 10; i++) {
		time = CROCKFORD[t % 32] + time;
		t = Math.floor(t / 32);
	}
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let rand = "";
	for (const b of bytes) rand += CROCKFORD[b % 32];
	return time + rand;
}

/** The millisecond time encoded in a ULID. */
export function ulidTime(id: string): number {
	let t = 0;
	for (const c of id.slice(0, 10)) t = t * 32 + CROCKFORD.indexOf(c);
	return t;
}

/** A random JMAP id: 1 type letter plus 20 base32 characters (RFC 8620 section 1.2 safe). */
export function newId(prefix: string): string {
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	let out = prefix;
	for (const b of bytes) out += CROCKFORD[b % 32];
	return out.toLowerCase();
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", data);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(s);
}

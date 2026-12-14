// SPDX-License-Identifier: AGPL-3.0-only
// Duplicate grouping (rule 3): a hash of the message with
// transit headers removed, so a redelivery that only gained Received or ARC fields hashes the same.

/** Header fields added in transit, dropped before hashing. */
const TRANSIT =
	/^(received|authentication-results|arc-[a-z-]+|x-[a-z0-9-]+|delivered-to|return-path)$/i;

/** Longest header block decoded for hashing. Past it the raw bytes are hashed as they are. */
export const MAX_HASHED_HEADER = 512 * 1024;

/**
 * Index just past the blank line that ends the header, and where that line starts. Null when no
 * blank line ends a header block of at most MAX_HASHED_HEADER bytes.
 */
function headerEnd(raw: Uint8Array): { head: number; body: number } | null {
	const limit = Math.min(raw.length, MAX_HASHED_HEADER + 1);
	for (let i = 0; i < limit; i++) {
		if (raw[i] !== 10) continue;
		if (raw[i + 1] === 10) return { head: i, body: i + 2 };
		if (raw[i + 1] === 13 && raw[i + 2] === 10) return { head: i, body: i + 3 };
	}
	return raw.length <= MAX_HASHED_HEADER ? { head: raw.length, body: raw.length } : null;
}

async function hex(stream: DigestStream): Promise<string> {
	return [...new Uint8Array(await stream.digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * SHA-256 of the message with transit header fields removed (header order otherwise kept). Only
 * the header is decoded; the body is hashed from the original bytes, so a large message isn't
 * copied into a string. A header block over MAX_HASHED_HEADER (or a message without a blank line
 * past that size) is hashed raw, never decoded.
 */
export async function contentHash(raw: Uint8Array): Promise<string> {
	const ends = headerEnd(raw);
	if (!ends) {
		const stream = new crypto.DigestStream("SHA-256");
		const w = stream.getWriter();
		await w.write(raw);
		await w.close();
		return hex(stream);
	}
	const { head: end, body } = ends;
	// The header line before the blank line ends at `end`, minus its CR.
	const headBytes = raw.subarray(0, end > 0 && raw[end - 1] === 13 ? end - 1 : end);
	let head = "";
	for (let i = 0; i < headBytes.length; i += 8192)
		head += String.fromCharCode(...headBytes.subarray(i, i + 8192));
	const fields = head.split(/\r?\n(?![ \t])/).filter((f) => {
		// A line without a colon isn't a field: kept as content, never read as a transit name.
		const colon = f.indexOf(":");
		if (colon < 0) return f.length > 0;
		const name = f.slice(0, colon).trim();
		return name && !TRANSIT.test(name);
	});
	const kept = `${fields.map((f) => f.replace(/\r?\n/g, "\n")).join("\n")}\n\n`;
	const keptBytes = new Uint8Array(kept.length);
	for (let i = 0; i < kept.length; i++) keptBytes[i] = kept.charCodeAt(i) & 0xff;
	const stream = new crypto.DigestStream("SHA-256");
	const w = stream.getWriter();
	await w.write(keptBytes);
	await w.write(raw.subarray(body));
	await w.close();
	return hex(stream);
}

/** Without a Message-ID a match must be within 24 hours, with one within 72 hours. */
export function duplicateWindowMs(hasMessageId: boolean): number {
	return (hasMessageId ? 72 : 24) * 60 * 60_000;
}

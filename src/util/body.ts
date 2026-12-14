// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reads a request body, stopping once it passes `max` bytes, so a chunked body without
 * Content-Length can't be buffered past the limit. Null when it is too large.
 */
export async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
	if (Number(req.headers.get("content-length") ?? 0) > max) return null;
	if (!req.body) return new Uint8Array();
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out;
}

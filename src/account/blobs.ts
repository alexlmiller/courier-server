// SPDX-License-Identifier: AGPL-3.0-only
// Blob ids map to R2 keys:
//   r<receiptId>          raw/<RECEIPTID>   inbound message, one per receipt
//   b<sha256>             blob/<sha256>     uploads and messages built by the server
//   <blobId>_<partId>     one MIME part of a message blob, decoded on read
//   <blobId>_<n>_<k>      part k of part n of a message blob, parsed as a message (splitPartBlobId)
import { MailcoreError, type ParsedEmail, partBytes } from "../mailcore";
import { sha256Hex } from "../util/ids";

export type BlobDownloadSpec =
	| { kind: "whole"; key: string }
	| { kind: "leaf-range"; key: string; offset: number; length: number }
	| { kind: "full-part"; key: string };

export function rawKey(receiptId: string): string {
	return `raw/${receiptId}`;
}

export function receiptKey(receiptId: string): string {
	return `receipt/${receiptId}.json`;
}

export function receiptBlobId(receiptId: string): string {
	return `r${receiptId.toLowerCase()}`;
}

export function blobKey(blobId: string): string | null {
	if (/^r[0-9a-z]{26}$/.test(blobId)) return rawKey(blobId.slice(1).toUpperCase());
	if (/^b[0-9a-f]{64}$/.test(blobId)) return `blob/${blobId.slice(1)}`;
	return null;
}

/**
 * The message and part of a part blob id. The part id is a mailcore u32 without leading zeros, so
 * each part has one id and none wraps to another part. `<base>_<n>_<k>` (`inner` k) names part k
 * of part n's bytes parsed as a message: a part of an email stored as part n of its message
 * (imported before imports copied parts) that no part id of the message names (src/jmap/mail.ts
 * emailPartBlobId). `base` is always the stored message.
 */
export function splitPartBlobId(
	blobId: string,
): { base: string; partId: number; inner?: number } | null {
	const m = /^([a-z0-9]+)_(0|[1-9]\d{0,9})(?:_(0|[1-9]\d{0,9}))?$/.exec(blobId);
	if (!m) return null;
	const partId = Number(m[2]);
	if (partId > 0xffffffff) return null;
	if (m[3] === undefined) return { base: m[1] as string, partId };
	const inner = Number(m[3]);
	return inner <= 0xffffffff ? { base: m[1] as string, partId, inner } : null;
}

/** The blob `blobId` names, from the bytes of the message it is in (or is), or null. */
export function blobFrom(message: Uint8Array, blobId: string): Uint8Array | null {
	const part = splitPartBlobId(blobId);
	if (!part) return message;
	try {
		const bytes = partBytes(message, part.partId);
		return part.inner === undefined ? bytes : partBytes(bytes, part.inner);
	} catch (e) {
		// A part id the message doesn't have names no blob.
		if (e instanceof MailcoreError) return null;
		throw e;
	}
}

export async function readBlob(bucket: R2Bucket, blobId: string): Promise<Uint8Array | null> {
	const part = splitPartBlobId(blobId);
	const key = blobKey(part ? part.base : blobId);
	if (!key) return null;
	const obj = await bucket.get(key);
	if (!obj) return null;
	return blobFrom(new Uint8Array(await obj.arrayBuffer()), blobId);
}

/**
 * Byte range of a leaf MIME part within its raw message blob, or null when the part must be read
 * from the full message (root, multipart, message/*, or nested inside a message/* ancestor).
 */
export function leafPartRange(
	parsed: Pick<ParsedEmail, "parts">,
	size: number,
	partId: number,
): { offset: number; length: number } | null {
	if (partId === 0) return null;
	const byId = new Map(parsed.parts.map((x) => [x.partId, x]));
	const p = byId.get(partId);
	if (!p || p.isMultipart) return null;
	const type = p.type.toLowerCase();
	if (type.startsWith("multipart/") || type.startsWith("message/")) return null;
	// Never range-read a part whose ancestor is message/rfc822 or message/global.
	const seen = new Set<number>([partId]);
	let parentId = p.parentId;
	while (parentId !== null) {
		if (seen.has(parentId)) return null;
		seen.add(parentId);
		const parent = byId.get(parentId);
		if (!parent) return null;
		if (parent.type.toLowerCase().startsWith("message/")) return null;
		parentId = parent.parentId;
	}
	if (
		!(p.headerStart >= 0 && p.headerStart < p.bodyStart && p.bodyStart <= p.end && p.end <= size)
	) {
		return null;
	}
	return { offset: p.headerStart, length: p.end - p.headerStart };
}

/**
 * Opens a blob for HTTP download: whole blobs stream directly from R2 with zero Worker heap
 * buffering; leaf MIME parts read only their `[headerStart, end)` byte range from R2 and decode
 * that slice alone; complex/nested parts fall back to `readBlob`.
 */
export async function openBlobDownload(
	bucket: R2Bucket,
	blobId: string,
	spec: BlobDownloadSpec,
): Promise<{ body: ReadableStream | Uint8Array; size?: number } | null> {
	if (spec.kind === "whole") {
		const obj = await bucket.get(spec.key);
		if (!obj) return null;
		return { body: obj.body, size: obj.size };
	}
	if (spec.kind === "leaf-range") {
		const obj = await bucket.get(spec.key, {
			range: { offset: spec.offset, length: spec.length },
		});
		if (!obj) return null;
		const slice = new Uint8Array(await obj.arrayBuffer());
		if (slice.byteLength === spec.length) {
			try {
				const decoded = partBytes(slice, 0);
				return { body: decoded, size: decoded.byteLength };
			} catch (e) {
				if (!(e instanceof MailcoreError)) throw e;
				// Fall through to full-part read on unexpected slice parse error.
			}
		}
	}
	const bytes = await readBlob(bucket, blobId);
	if (!bytes) return null;
	return { body: bytes, size: bytes.byteLength };
}

// GC and writers in the same object coordinate per R2 key (src/account/gc.ts). A write waits for
// an in-flight delete of its key; GC skips a key while a write of it is in flight.
const deleting = new Map<string, Promise<void>>();
const writing = new Map<string, number>();

/** Waits until no delete of `key` is in flight. */
export async function awaitDelete(key: string): Promise<void> {
	for (let d = deleting.get(key); d; d = deleting.get(key)) await d;
}

/**
 * Marks `key` as being deleted. Returns null, and marks nothing, when a write of it is in flight
 * or another delete holds it; otherwise a function that ends the mark.
 */
export function beginDelete(key: string): (() => void) | null {
	if (writing.get(key) || deleting.has(key)) return null;
	let done = () => {};
	deleting.set(
		key,
		new Promise<void>((r) => {
			done = r;
		}),
	);
	return () => {
		deleting.delete(key);
		done();
	};
}

/** The content-addressed blob id of `bytes`. */
export async function blobIdFor(bytes: Uint8Array): Promise<string> {
	return `b${await sha256Hex(bytes)}`;
}

/** Stores bytes under a blob id from `blobIdFor`. */
export async function putBlob(bucket: R2Bucket, blobId: string, bytes: Uint8Array): Promise<void> {
	const key = blobKey(blobId);
	if (!key || !blobId.startsWith("b")) throw new Error(`not a content blob id: ${blobId}`);
	await awaitDelete(key);
	writing.set(key, (writing.get(key) ?? 0) + 1);
	try {
		await bucket.put(key, bytes, { sha256: blobId.slice(1) });
	} finally {
		const n = (writing.get(key) ?? 1) - 1;
		if (n) writing.set(key, n);
		else writing.delete(key);
	}
}

/** Stores content-addressed bytes. Returns the blob id. */
export async function writeBlob(bucket: R2Bucket, bytes: Uint8Array): Promise<string> {
	const blobId = await blobIdFor(bytes);
	await putBlob(bucket, blobId, bytes);
	return blobId;
}

// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { leafPartRange, openBlobDownload, readBlob } from "../src/account/blobs";
import { parseEmail } from "../src/mailcore";

const enc = new TextEncoder();

function makeSpyBucket(raw: Uint8Array) {
	const calls: Array<{ key: string; options?: R2GetOptions | undefined }> = [];
	const bucket = {
		async get(key: string, options?: R2GetOptions) {
			calls.push({ key, options });
			const range = options?.range as { offset?: number; length?: number } | undefined;
			const slice =
				range?.offset !== undefined && range?.length !== undefined
					? raw.subarray(range.offset, range.offset + range.length)
					: raw;
			return {
				size: slice.byteLength,
				body: new ReadableStream<Uint8Array>({
					start(ctrl) {
						ctrl.enqueue(slice);
						ctrl.close();
					},
				}),
				async arrayBuffer() {
					return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
				},
			};
		},
	} as unknown as R2Bucket;
	return { bucket, calls };
}

describe("streaming R2 & range-read blob downloads", () => {
	it("streams whole blobs directly from R2 without buffering via arrayBuffer", async () => {
		const payload = enc.encode("raw-whole-blob-bytes");
		const key = `blob/${"a".repeat(64)}`;
		const blobId = `b${"a".repeat(64)}`;
		const { bucket, calls } = makeSpyBucket(payload);

		const res = await openBlobDownload(bucket, blobId, { kind: "whole", key });
		expect(res).not.toBeNull();
		expect(res?.size).toBe(payload.byteLength);
		expect(res?.body).toBeInstanceOf(ReadableStream);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.options).toBeUndefined();

		const out = new Uint8Array(await new Response(res?.body).arrayBuffer());
		expect(out).toEqual(payload);
	});

	it("range-reads leaf MIME attachments and matches full readBlob byte-for-byte", async () => {
		const bigBody = "A".repeat(4096);
		const attachmentText = "Quarterly report CSV,2026,42\n";
		const b64 = Buffer.from(attachmentText).toString("base64");
		const raw = enc.encode(
			[
				"From: alice@example.com",
				"To: bob@example.com",
				"Subject: Report attached",
				"MIME-Version: 1.0",
				'Content-Type: multipart/mixed; boundary="bnd1"',
				"",
				"--bnd1",
				"Content-Type: text/plain; charset=utf-8",
				"",
				bigBody,
				"--bnd1",
				'Content-Type: text/csv; name="report.csv"',
				"Content-Transfer-Encoding: base64",
				'Content-Disposition: attachment; filename="report.csv"',
				"",
				b64,
				"--bnd1--",
				"",
			].join("\r\n"),
		);

		const parsed = parseEmail(raw);
		const attPartId = parsed.attachments[0];
		expect(attPartId).toBeDefined();
		const range = leafPartRange(parsed, raw.byteLength, attPartId as number);
		expect(range).not.toBeNull();
		// Confirm the range is strictly smaller than the full email (skips the 4KB text body).
		expect((range as { length: number }).length).toBeLessThan(raw.byteLength - 3500);

		const baseId = `b${"b".repeat(64)}`;
		const key = `blob/${"b".repeat(64)}`;
		const partBlobId = `${baseId}_${attPartId}`;
		const { bucket, calls } = makeSpyBucket(raw);

		const ranged = await openBlobDownload(bucket, partBlobId, {
			kind: "leaf-range",
			key,
			...(range as { offset: number; length: number }),
		});
		expect(ranged).not.toBeNull();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.options?.range).toEqual(range);

		const expected = await readBlob(bucket, partBlobId);
		expect(ranged?.body).toEqual(expected);
		expect(new TextDecoder().decode(ranged?.body as Uint8Array)).toBe(attachmentText);
	});

	it("refuses leaf-range for parts nested under message/rfc822", () => {
		const inner = [
			"From: carol@example.com",
			"To: dave@example.com",
			"Subject: Inner",
			"Content-Type: text/plain",
			"",
			"Secret inner text",
		].join("\r\n");
		const outer = enc.encode(
			[
				"From: alice@example.com",
				"To: bob@example.com",
				"Subject: Forwarded",
				"MIME-Version: 1.0",
				'Content-Type: multipart/mixed; boundary="outer1"',
				"",
				"--outer1",
				"Content-Type: text/plain",
				"",
				"See attached",
				"--outer1",
				"Content-Type: message/rfc822",
				"",
				inner,
				"--outer1--",
				"",
			].join("\r\n"),
		);
		const parsed = parseEmail(outer);
		const rfc822 = parsed.parts.find((p) => p.type.toLowerCase() === "message/rfc822");
		expect(rfc822).toBeDefined();
		expect(
			leafPartRange(parsed, outer.byteLength, (rfc822 as { partId: number }).partId),
		).toBeNull();
		for (const child of parsed.parts.filter((p) => p.parentId === rfc822?.partId)) {
			expect(leafPartRange(parsed, outer.byteLength, child.partId)).toBeNull();
		}
	});
});

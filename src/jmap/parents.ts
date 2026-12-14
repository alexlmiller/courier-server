// SPDX-License-Identifier: AGPL-3.0-only
// Reads of the R2 objects ("parents") a set of blobs or emails lives in. A part blob id
// (`<base>_<n>`, src/account/blobs.ts) is read with its whole message, so a method sizes and
// charges each parent once before it reads any, then reads each once and shares the bytes between
// the ownership check (mail.ts blobOwned) and what it extracts.
import { blobKey, readBlob, splitPartBlobId } from "../account/blobs";
import { MethodError } from "./protocol";

/** The R2 object `blobId` is read from: its message for a part id, else the blob itself. */
export function parentOf(blobId: string): string {
	return splitPartBlobId(blobId)?.base ?? blobId;
}

/**
 * `items` grouped by parent: groups in the order of their first item, items in their order. A
 * method that works through the groups holds one parent at a time and reads each once.
 */
export function byParent<T>(items: Iterable<T>, blobIdOf: (item: T) => string): T[][] {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const parent = parentOf(blobIdOf(item));
		const group = groups.get(parent);
		if (group) group.push(item);
		else groups.set(parent, [item]);
	}
	return [...groups.values()];
}

/**
 * The parents one method reads, under one byte budget. Each parent is charged once, and a charge
 * past `limit` throws `error`; the first present parent goes through unless `firstAlways` is
 * false. A parent R2 has no object for when it is charged is recorded absent: it costs nothing
 * and read() answers null for it without a GET, so an object written after the charge is never
 * read uncharged.
 */
export class ParentReads {
	private readonly charged = new Map<string, number>();
	private readonly absent = new Set<string>();
	private total = 0;
	private held: { parent: string; raw: Uint8Array | null } | null = null;

	constructor(
		private readonly bucket: R2Bucket,
		private readonly limit: number,
		private readonly error: () => MethodError,
		private readonly firstAlways = true,
	) {}

	/**
	 * Charges the parent of `blobId` once: `size` when the caller knows the parent's size (an
	 * email stored whole: its row size), else its R2 size. A parent with no R2 object is absent.
	 */
	async charge(blobId: string, size?: number): Promise<void> {
		const parent = parentOf(blobId);
		if (this.charged.has(parent) || this.absent.has(parent)) return;
		let n = size;
		if (n === undefined) {
			const key = blobKey(parent);
			const head = key ? await this.bucket.head(key) : null;
			// Another charge of the same parent ran while R2 answered.
			if (this.charged.has(parent) || this.absent.has(parent)) return;
			if (!head) {
				this.absent.add(parent);
				return;
			}
			n = head.size;
		}
		this.total += n;
		if (this.total > this.limit && (this.charged.size > 0 || !this.firstAlways)) throw this.error();
		this.charged.set(parent, n);
	}

	/** Bytes charged so far. */
	get bytes(): number {
		return this.total;
	}

	/**
	 * The bytes of the parent of `blobId`, which must have been charged. The last parent read is
	 * held, so the items of one byParent group share one read.
	 */
	async read(blobId: string): Promise<Uint8Array | null> {
		const parent = parentOf(blobId);
		if (this.absent.has(parent)) return null;
		if (!this.charged.has(parent)) throw new Error(`parent ${parent} read before it was charged`);
		if (this.held?.parent !== parent) {
			this.held = null;
			this.held = { parent, raw: await readBlob(this.bucket, parent) };
		}
		return this.held.raw;
	}

	/** Drops the held parent. */
	release(): void {
		this.held = null;
	}
}

/** The requestTooLarge a ParentReads budget throws. */
export function tooLarge(what: string, limit: number, advice: string): () => MethodError {
	return () =>
		new MethodError("requestTooLarge", `${what} over ${limit} bytes in one call; ${advice}`);
}

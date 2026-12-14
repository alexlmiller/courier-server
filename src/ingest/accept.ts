// SPDX-License-Identifier: AGPL-3.0-only
// Durable receipt processing, shared by the email() handler and the
// Ingest entrypoint that other Email Workers call through a service binding.

import type { ReceiptRecord } from "../account/AccountDO";
import { rawKey, receiptKey } from "../account/blobs";
import { accountStub } from "../account/stub";
import { sha256Hex, ulid } from "../util/ids";
import type { IngestMessage } from "./types";

/** Longest Authentication-Results value a receipt keeps. It is diagnostic; spam reads the MIME. */
export const MAX_AUTH_RESULTS = 4096;

export interface Delivery {
	mailFrom: string;
	rcptTo: string;
	/** Provenance only, never an authentication bypass. */
	source: string;
	authResults: string | null;
	forwardTo: string | null;
}

/**
 * Stores raw MIME and the receipt record in R2, then commits the receipt in the AccountDO.
 * Throws if any of those fail, so the caller can retry. Enqueueing never throws: the watchdog
 * re-enqueues receipts stuck in `received`. Returns the receipt id.
 */
export async function acceptMessage(
	env: Env,
	raw: Uint8Array,
	d: Delivery,
): Promise<ReceiptRecord> {
	const receiptId = ulid();
	const accountId = env.ACCOUNT_ID;
	const sha256 = await sha256Hex(raw);
	await env.BLOBS.put(rawKey(receiptId), raw, { sha256 });

	const record: ReceiptRecord = {
		receiptId,
		accountId,
		receivedAt: Date.now(),
		mailFrom: d.mailFrom,
		rcptTo: d.rcptTo,
		source: d.source,
		rawKey: rawKey(receiptId),
		size: raw.length,
		sha256,
		authResults: d.authResults?.slice(0, MAX_AUTH_RESULTS) ?? null,
		forwardTo: d.forwardTo,
	};
	await env.BLOBS.put(receiptKey(receiptId), JSON.stringify(record), {
		httpMetadata: { contentType: "application/json" },
	});
	await accountStub(env, accountId).recordReceipt(record);
	return record;
}

export async function enqueue(env: Env, record: ReceiptRecord): Promise<void> {
	try {
		const msg: IngestMessage = { receiptId: record.receiptId, accountId: record.accountId };
		await env.INGEST_QUEUE.send(msg);
	} catch (e) {
		console.error("enqueue failed; the watchdog will re-enqueue", record.receiptId, e);
	}
}

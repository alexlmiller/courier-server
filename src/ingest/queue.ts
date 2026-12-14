// SPDX-License-Identifier: AGPL-3.0-only
// Ingest consumer: raw MIME from R2, parsed by mailcore, stored by the AccountDO. Idempotent on
// receiptId, so a redelivered queue message never creates a second Email.

import { rawKey } from "../account/blobs";
import { parseInbound } from "../account/bounces";
import { accountStub } from "../account/stub";
import { mailbox } from "../household/runtime";
import { MailcoreError } from "../mailcore";
import { loginAnchors } from "../push/links";
import { contentHash } from "./dedupe";
import type { IngestMessage } from "./types";

/** wrangler.jsonc `max_retries`: the last delivery marks the receipt failed instead of the DLQ. */
const MAX_RETRIES = 10;

export async function handleIngestBatch(
	batch: MessageBatch<IngestMessage>,
	base: Env,
	_ctx: ExecutionContext,
): Promise<void> {
	for (const msg of batch.messages) {
		const { receiptId, accountId } = msg.body;
		let account: ReturnType<typeof accountStub> | undefined;
		try {
			const env = await mailbox(base, accountId);
			account = accountStub(env, accountId);
			const obj = await env.BLOBS.get(rawKey(receiptId));
			if (!obj) throw new Error(`raw/${receiptId} missing`);
			const raw = new Uint8Array(await obj.arrayBuffer());
			let parsed: ReturnType<typeof parseInbound>;
			try {
				parsed = parseInbound(raw);
			} catch (e) {
				if (e instanceof MailcoreError) {
					await account.failReceipt(receiptId, e.message);
					msg.ack();
					continue;
				}
				throw e;
			}
			await account.ingest(receiptId, parsed, await contentHash(raw), loginAnchors(raw, parsed));
			msg.ack();
		} catch (e) {
			console.error("ingest failed", receiptId, e);
			// Out of retries: a failed receipt is alerted and can be retried.
			if (account && msg.attempts > MAX_RETRIES) {
				try {
					await account.failReceipt(receiptId, `ingest failed: ${(e as Error)?.message ?? e}`);
					msg.ack();
					continue;
				} catch (f) {
					console.error("failReceipt failed", receiptId, f);
				}
			}
			msg.retry({ delaySeconds: Math.min(300, 10 * 2 ** msg.attempts) });
		}
	}
}

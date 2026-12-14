// SPDX-License-Identifier: AGPL-3.0-only
// Email Routing entry point: commit a receipt before accepting delivery.

import { accountStub } from "../account/stub";
import { delivery } from "../household/runtime";
import { acceptMessage, enqueue } from "./accept";

/**
 * 1-3. store raw MIME and the receipt record, commit the receipt (acceptance; throws on failure,
 *      so the sender retries)
 * 4.   shadow forward (only when SHADOW_FORWARD_TO is set), outcome recorded, never throws
 * 5.   enqueue for parsing
 */
export async function handleEmail(
	message: ForwardableEmailMessage,
	env: Env,
	_ctx: ExecutionContext,
): Promise<void> {
	// The raw stream can be read once; 25 MiB fits comfortably in memory.
	const scoped = await delivery(env, message.to);
	if (!scoped) {
		message.setReject("Unknown recipient");
		return;
	}
	env = scoped;
	const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
	const forwardTo = env.SHADOW_FORWARD_TO || null;
	const record = await acceptMessage(env, raw, {
		mailFrom: message.from,
		rcptTo: message.to,
		source: "routing",
		// Every field, joined by the runtime; kept capped for diagnosis. Spam reads the first field
		// from the stored MIME.
		authResults: message.headers.get("authentication-results"),
		forwardTo,
	});

	// Nothing from here on may throw back to Email Routing: a retry is a second receipt.
	if (forwardTo) {
		let state: "accepted" | "failed" = "accepted";
		try {
			await message.forward(forwardTo);
		} catch (e) {
			state = "failed";
			console.error("shadow forward failed", record.receiptId, e);
		}
		try {
			await accountStub(env, record.accountId).recordForward(record.receiptId, state);
		} catch (e) {
			console.error("recordForward failed; the receipt stays pending", record.receiptId, e);
		}
	}
	await enqueue(env, record);
}

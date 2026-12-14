// SPDX-License-Identifier: AGPL-3.0-only
// Service-binding entrypoint for Email Workers that already deliver mail elsewhere (shadow mode on
// an upstream route). The caller forwards to Gmail first and calls this afterwards, isolated, so a
// failure here never affects live mail.

import { WorkerEntrypoint } from "cloudflare:workers";
import { delivery } from "../household/runtime";
import { acceptMessage, enqueue } from "./accept";

export interface ShadowDelivery {
	raw: ArrayBuffer;
	mailFrom: string;
	rcptTo: string;
	/** Name of the calling Worker, recorded as `worker:<name>`. */
	worker: string;
	authResults: string | null;
}

export class Ingest extends WorkerEntrypoint<Env> {
	async deliver(d: ShadowDelivery): Promise<{ receiptId: string }> {
		if (!/^[a-z0-9-]{1,63}$/.test(d.worker)) throw new Error("invalid worker name");
		const env = await delivery(this.env, d.rcptTo);
		if (!env) throw new Error("Unknown recipient");
		const record = await acceptMessage(env, new Uint8Array(d.raw), {
			mailFrom: d.mailFrom,
			rcptTo: d.rcptTo,
			source: `worker:${d.worker}`,
			authResults: d.authResults,
			forwardTo: null,
		});
		await enqueue(env, record);
		return { receiptId: record.receiptId };
	}
}

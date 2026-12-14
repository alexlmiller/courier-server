// SPDX-License-Identifier: AGPL-3.0-only
// Operator alerts from the watchdog. They go to
// ALERT_WEBHOOK_URL, outside this Worker and the AccountDO, so they still fire when mail handling
// is what broke. Without the secret they are only logged.
import type { ForwardProblem, ReceiptProblem, SentCopyProblem } from "./account/AccountDO";

export interface WatchdogReport {
	overdueMs: number;
	requeued: number;
	backupError: string | null;
	forwards: ForwardProblem[];
	receipts?: ReceiptProblem[];
	sentCopies?: SentCopyProblem[];
}

/** Problems one alert names; only those are marked alerted, the rest come in later alerts. */
export const ALERT_LIST = 20;

/** Jobs this late mean the alarm loop stopped. */
const OVERDUE_ALERT_MS = 30 * 60_000;

/** A sender-controlled value as one short line with no markup a chat client would render. */
function plain(s: string): string {
	return JSON.stringify(s.replace(/[\p{Cc}<>@`*_[\]]/gu, "?").slice(0, 120));
}

/** One alert text for everything that needs a person, or null when all is well. */
export function alertText(r: WatchdogReport): string | null {
	const lines: string[] = [];
	if (r.forwards.length) {
		lines.push(
			`${r.forwards.length} shadow forward(s) to Gmail failed or were never confirmed. Check Gmail for each and resolve with POST /admin/forwards/<receiptId>/resolve:`,
		);
		for (const f of r.forwards.slice(0, ALERT_LIST))
			lines.push(
				`- ${f.receiptId} ${f.state}, received ${new Date(f.receivedAt).toISOString()}, envelope from ${plain(f.mailFrom)}`,
			);
		if (r.forwards.length > ALERT_LIST)
			lines.push(`- and ${r.forwards.length - ALERT_LIST} more (GET /admin/forwards)`);
	}
	const receipts = r.receipts ?? [];
	if (receipts.length) {
		lines.push(
			`${receipts.length} received message(s) could not be ingested. Fix the cause, then retry each with POST /admin/receipts/<receiptId>/retry:`,
		);
		for (const p of receipts.slice(0, ALERT_LIST))
			lines.push(
				`- ${p.receiptId}, received ${new Date(p.receivedAt).toISOString()}: ${plain(p.error ?? "unknown error")}`,
			);
		if (receipts.length > ALERT_LIST)
			lines.push(`- and ${receipts.length - ALERT_LIST} more, in the next alerts`);
	}
	const copies = r.sentCopies ?? [];
	if (copies.length) {
		lines.push(
			`${copies.length} sent message(s) have no Sent copy: the job failed for good. Fix the cause, then POST /admin/sentcopies/<submissionId>/retry (or /discard):`,
		);
		for (const p of copies.slice(0, ALERT_LIST))
			lines.push(
				`- ${p.submissionId}${p.hidden ? " (destroyed by the client)" : ""}: ${plain(p.error ?? "unknown error")}`,
			);
		if (copies.length > ALERT_LIST)
			lines.push(`- and ${copies.length - ALERT_LIST} more (GET /admin/sentcopies)`);
	}
	if (r.backupError) lines.push(`Backup failed: ${r.backupError}`);
	if (r.overdueMs > OVERDUE_ALERT_MS)
		lines.push(`Jobs are ${Math.round(r.overdueMs / 60_000)} minutes overdue.`);
	return lines.length ? lines.join("\n") : null;
}

/**
 * Posts `{"title", "text"}` to ALERT_WEBHOOK_URL (Bearer ALERT_WEBHOOK_TOKEN if set). Returns true
 * when the webhook accepted it.
 */
export async function sendAlert(
	env: Env,
	text: string,
	fetcher: typeof fetch = fetch,
): Promise<boolean> {
	console.error("ALERT", text);
	const url = env.ALERT_WEBHOOK_URL;
	if (!url) return false;
	if (!url.startsWith("https://")) {
		console.error("ALERT_WEBHOOK_URL must be https; alert not sent");
		return false;
	}
	try {
		// A redirect would be followed as a GET and could look like success.
		const res = await fetcher(url, {
			method: "POST",
			redirect: "manual",
			headers: {
				"content-type": "application/json",
				...(env.ALERT_WEBHOOK_TOKEN ? { authorization: `Bearer ${env.ALERT_WEBHOOK_TOKEN}` } : {}),
			},
			body: JSON.stringify({ title: "courier-server", text }),
			signal: AbortSignal.timeout(10_000),
		});
		await res.body?.cancel();
		if (!res.ok) console.error("alert webhook returned", res.status);
		return res.ok;
	} catch (e) {
		// The message only: the error can carry the webhook URL.
		console.error("alert webhook failed", (e as Error)?.name ?? "error");
		return false;
	}
}

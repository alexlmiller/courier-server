// SPDX-License-Identifier: AGPL-3.0-only
import { invalidateSpamProfile } from "../account/hybrid-train";
import type { Store } from "../account/store";
import { destroyEmailRow, orphanBlob } from "../jmap/mail";

type Row = {
	remote_id: string;
	email_id: string | null;
	projection: string | null;
	status: string;
};

/** Forget a disconnected source in bounded batches following passkey approval.
 * Never remove a live delivery, a shared copy, an edited copy or a submission. */
export function purgeBatch(store: Store, id: string, confirmation: string, continuation: boolean) {
	return store.tx(() => {
		const source = store.one<{ email: string; status: string }>(
			"SELECT email,status FROM gmail_source WHERE id=?",
			id,
		);
		if (
			!source ||
			(continuation
				? source.status !== "purging"
				: !["unlinked", "complete"].includes(source.status)) ||
			confirmation !== source.email
		)
			throw new Error("unlink-and-confirm");
		if (!continuation) invalidateSpamProfile(store);
		const rows = store.all<Row>(
			"SELECT remote_id,email_id,projection,status FROM gmail_item WHERE source=? ORDER BY remote_id LIMIT 50",
			id,
		);
		let deleted = 0,
			kept = 0;
		for (const row of rows) {
			const email = row.email_id;
			if (email) {
				const copy = store.one<{
					blob_id: string;
					imported_by: string | null;
					receipt_id: string | null;
				}>("SELECT blob_id,imported_by,receipt_id FROM email WHERE id=?", email);
				if (copy) {
					const safe =
						copy.imported_by === "google" &&
						!copy.receipt_id &&
						row.projection &&
						["imported", "removed"].includes(row.status) &&
						!store.one(
							"SELECT 1 FROM gmail_item WHERE email_id=? AND (source!=? OR remote_id!=?)",
							email,
							id,
							row.remote_id,
						) &&
						!store.one("SELECT 1 FROM outbox WHERE blob_id=?", copy.blob_id) &&
						!store.one("SELECT 1 FROM outbox WHERE email_id=? OR sent_copy_id=?", email, email);
					if (
						safe &&
						row.projection ===
							JSON.stringify({
								mailboxes: store
									.all(
										"SELECT mailbox_id FROM email_mailbox WHERE email_id=? ORDER BY mailbox_id",
										email,
									)
									.map((r) => r.mailbox_id),
								keywords: store
									.all("SELECT keyword FROM email_keyword WHERE email_id=? ORDER BY keyword", email)
									.map((r) => r.keyword),
							}) &&
						destroyEmailRow(store, email)
					) {
						orphanBlob(store, copy.blob_id);
						deleted++;
					} else kept++;
				}
			}
			store.run("DELETE FROM gmail_item WHERE source=? AND remote_id=?", id, row.remote_id);
		}
		const more = !!store.one("SELECT 1 FROM gmail_item WHERE source=? LIMIT 1", id);
		if (!more) {
			store.run("DELETE FROM gmail_label WHERE source=?", id);
			store.run("DELETE FROM gmail_source WHERE id=?", id);
			const seq = store.change("Setting", id, "d");
			store.tombstone("Setting", id, null, seq);
		} else store.change("Setting", id, "u");
		return { deleted, kept, more };
	});
}

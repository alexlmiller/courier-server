// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { writeBlob } from "../src/account/blobs";
import { MIGRATIONS, migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { getState } from "../src/backup/journal";
import {
	destroyEmailRow,
	emailImport,
	emailQuery,
	ensureDefaultMailboxes,
	insertEmail,
	type MailContext,
	mailboxByRole,
} from "../src/jmap/mail";
import { parseEmail } from "../src/mailcore";

const raw = new TextEncoder().encode(
	[
		"From: sender@example.com",
		"To: reader@example.com",
		"Subject: Shipment details",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="files"',
		"",
		"--files",
		"Content-Type: text/plain",
		"",
		"Oranges and details",
		"--files",
		"Content-Type: application/pdf",
		"Content-Disposition: attachment; filename*=utf-8''R%C3%A9sum%C3%A9-2025.pdf",
		"",
		"doNotIndexThis",
		"--files",
		"Content-Type: text/plain",
		'Content-Disposition: attachment; filename="Details - Northwind.txt"',
		"",
		"unsearchableattachment",
		"--files",
		"Content-Type: image/png",
		'Content-Disposition: inline; filename="footerlogo.png"',
		"Content-ID: <logo>",
		"",
		"logo",
		"--files--",
		"",
	].join("\r\n"),
);

function context(state: DurableObjectState): MailContext {
	const store = new Store(state.storage, env.ACCOUNT_ID);
	store.tx(() => ensureDefaultMailboxes(store));
	return { store, bucket: env.BLOBS, domain: "household.test" };
}

function find(ctx: MailContext, filter: Record<string, unknown>, collapseThreads = false) {
	return emailQuery(ctx, {
		accountId: env.ACCOUNT_ID,
		filter,
		collapseThreads,
		calculateTotal: true,
	}).ids;
}

describe("attachment filename search", () => {
	it("matches imported filenames in text, preserving scoped filters and ignoring file contents", async () => {
		await runInDurableObject(
			namedStub(env, "filename-import"),
			async (instance: AccountDO, state) => {
				const ctx = context(state);
				const { store } = ctx;
				const archive = mailboxByRole(store, "archive") as string;
				const blobId = await writeBlob(env.BLOBS, raw);
				await instance.registerUpload(blobId, "message/rfc822", raw.length);
				const result = await emailImport(ctx, {
					accountId: env.ACCOUNT_ID,
					contextual: false,
					emails: { one: { blobId, mailboxIds: { [archive]: true } } },
				});
				const id = (result.created as { one: { id: string } }).one.id;
				for (const text of [
					"resume",
					"RÉSUMÉ-2025.pdf",
					"pdf",
					"north",
					"resume northwind",
					"shipment resume",
					"oranges northwind",
					"details resume",
					"Details - Northwind.txt",
					"shipment — résumé",
				]) {
					expect(find(ctx, { text, hasAttachment: true, inMailbox: archive }, true), text).toEqual([
						id,
					]);
				}
				for (const text of [
					"details missing",
					"- ... —",
					"footerlogo",
					"donotindexthis",
					"unsearchableattachment",
					"missing OR resume",
				]) {
					expect(find(ctx, { text }), text).toEqual([]);
				}
				for (const key of ["body", "subject", "from", "to", "cc", "bcc"]) {
					expect(find(ctx, { [key]: "northwind" }), key).toEqual([]);
				}
				expect(find(ctx, { text: "resume", hasAttachment: false })).toEqual([]);
				expect(
					find(ctx, { operator: "AND", conditions: [{ text: "oranges" }, { text: "northwind" }] }),
				).toEqual([id]);
				// Restore rebuilds both indexes from MIME.
				store.run("DELETE FROM email_fts_names");
				expect(find(ctx, { text: "resume" })).toEqual([]);
				await (instance as unknown as { reindex(after: number): Promise<void> }).reindex(0);
				expect(find(ctx, { text: "resume" })).toEqual([id]);
				store.tx(() => destroyEmailRow(store, id));
				expect(store.all("SELECT rowid FROM email_fts_names")).toEqual([]);
			},
		);
	});

	it("upgrades old mail in batches from metadata alone while ordinary search keeps working", async () => {
		await runInDurableObject(
			namedStub(env, "filename-upgrade"),
			async (instance: AccountDO, state) => {
				const ctx = context(state);
				const { store } = ctx;
				const archive = mailboxByRole(store, "archive") as string;
				const parsed = parseEmail(raw);
				const ids = store
					.tx(() =>
						Array.from({ length: 70 }, (_, i) =>
							insertEmail(store, {
								blobId: "missing",
								receiptId: null,
								parsed,
								receivedAt: 1000 + i,
								mailboxIds: [archive],
								keywords: [],
							}),
						),
					)
					.reverse();
				const sql = state.storage.sql;
				for (const table of [
					"gmail_label",
					"gmail_secret",
					"gmail_item",
					"gmail_source",
					"household_activity",
					"shared_email_state",
					"shared_note",
					"shared_mention",
				])
					sql.exec(`DROP TABLE ${table}`);
				sql.exec("DROP INDEX gmail_receipt_match");
				sql.exec("DROP INDEX shared_replies");
				sql.exec("DROP INDEX calendar_google_subject");
				sql.exec("ALTER TABLE cal_account DROP COLUMN google_sub");
				sql.exec("ALTER TABLE cal_account DROP COLUMN google_can_write");
				sql.exec("DROP TABLE email_fts_names");
				sql.exec("DROP INDEX dismissed_template");
				sql.exec("ALTER TABLE triage DROP COLUMN cards");
				sql.exec("ALTER TABLE triage DROP COLUMN sensitive");
				sql.exec("ALTER TABLE triage DROP COLUMN auth_dismissed");
				const previous = MIGRATIONS.findIndex((m) =>
					m.includes("CREATE VIRTUAL TABLE email_fts_names"),
				);
				expect(previous).toBeGreaterThan(0);
				sql.exec("UPDATE _schema SET version = ?", previous);
				migrate(state.storage);
				expect(getState(sql, "filename_index_pending")).toBe("1");
				expect(find(ctx, { text: "oranges" })).toEqual(ids);
				expect(find(ctx, { text: "northwind" })).toEqual([]);
				const before = store.state("Email");
				(instance as unknown as { bootstrap(): void }).bootstrap();
				await instance.alarm();
				expect(getState(sql, "filename_index_pending")).toBeUndefined();
				expect(find(ctx, { text: "northwind" })).toEqual(ids);
				expect(store.state("Email")).toBe(before);
				expect(
					store.all("SELECT id FROM job WHERE kind='index-filenames' AND state='done'").length,
				).toBeGreaterThan(1);
				expect(store.all("SELECT id FROM journal WHERE stmt LIKE '%email_fts_names%'")).toEqual([]);
			},
		);
	});
});

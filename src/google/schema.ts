// SPDX-License-Identifier: AGPL-3.0-only
export const GOOGLE_JOURNALED = ["gmail_source", "gmail_item", "gmail_label"];

// No access token, refresh token or PKCE secret belongs in a backup or job payload.
export const GOOGLE_MIGRATION = `
ALTER TABLE cal_account ADD COLUMN google_sub TEXT;
ALTER TABLE cal_account ADD COLUMN google_can_write INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX calendar_google_subject ON cal_account(google_sub);
CREATE TABLE gmail_source (
 id TEXT PRIMARY KEY, subject TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
 mode TEXT NOT NULL, status TEXT NOT NULL, gen INTEGER NOT NULL DEFAULT 0,
 phase TEXT NOT NULL DEFAULT 'start', cursor TEXT, page TEXT, inventory INTEGER NOT NULL DEFAULT 0,
 pending TEXT, labels_at INTEGER, last_ok INTEGER, error TEXT, failures INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE gmail_secret (id TEXT PRIMARY KEY, sealed TEXT NOT NULL) STRICT;
CREATE TABLE gmail_item (
 source TEXT NOT NULL, remote_id TEXT NOT NULL, email_id TEXT, labels TEXT NOT NULL,
 projection TEXT, status TEXT NOT NULL, inventory INTEGER NOT NULL, size INTEGER NOT NULL,
 PRIMARY KEY(source,remote_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX gmail_inventory ON gmail_item(source,inventory);
CREATE INDEX gmail_status ON gmail_item(source,status);
CREATE INDEX gmail_by_email ON gmail_item(email_id);

CREATE INDEX IF NOT EXISTS gmail_receipt_match ON receipt(sha256);
CREATE TABLE gmail_label (
 source TEXT NOT NULL, label TEXT NOT NULL, name TEXT NOT NULL, mailbox_id TEXT,
 PRIMARY KEY(source,label)
) STRICT, WITHOUT ROWID;
`;

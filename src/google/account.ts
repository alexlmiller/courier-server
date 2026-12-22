// SPDX-License-Identifier: AGPL-3.0-only
import { invalidateSpamProfile } from "../account/hybrid-train";
import type { Store } from "../account/store";
import type { Consent } from "../admin/google";
import { sealUrl } from "../dav/feed";
import { googleClient } from "../dav/google-sync";
import { saveAccount } from "../jmap/calendar-sync";
import { triggerGoogleResync } from "../jmap/google-calendar";
import { newId } from "../util/ids";
import { clearGmailCache, type GoogleEnv, gmailKey, purgeSource, schedule } from "./gmail";
import { takeout } from "./takeout";

export { runGmailJob } from "./gmail";

export type GoogleAction =
	| { kind: "connect"; grant: Consent; email: string; token: string }
	| { kind: "status" }
	| { kind: "purge"; id: string; confirmation: string; generation: number }
	| { kind: "takeout"; raw: Uint8Array }
	| {
			kind: "dismiss-exception";
			source?: string;
			remoteId?: string;
			all?: boolean;
	  }
	| { kind: "pause" | "resume" | "unlink" | "rescan"; id: string };

const OAUTH_EXPIRY_REMINDER_DAYS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function googleAction(store: Store, env: GoogleEnv, action: GoogleAction) {
	if (action.kind === "status") {
		const now = Date.now();
		const sources = store
			.all<{
				id: string;
				email: string;
				generation: number;
				mode: string;
				phase: string;
				lastOk: number | null;
				error: string | null;
				status: string;
			}>(`SELECT g.id,g.email,g.gen AS generation,g.mode,g.phase,g.last_ok AS lastOk,g.error,
 CASE WHEN g.status IN ('active','paused') AND t.id IS NULL THEN 'reconnect' ELSE g.status END AS status
 FROM gmail_source g LEFT JOIN gmail_secret t ON g.id=t.id ORDER BY g.email`)
			.map((s) => {
				const ageDays = s.lastOk ? Math.max(0, Math.floor((now - s.lastOk) / DAY_MS)) : null;
				return {
					...s,
					connectedAgeDays: ageDays,
					expiryReminder:
						s.status === "active" && ageDays !== null && ageDays >= OAUTH_EXPIRY_REMINDER_DAYS,
				};
			});
		const calendar = store
			.all<{
				id: string;
				email: string;
				writable: number;
				createdAt: number;
				lastOkAt: number | null;
			}>(
				"SELECT id,email,google_can_write AS writable,created_at AS createdAt,last_ok_at AS lastOkAt FROM cal_account ORDER BY email",
			)
			.map((c) => {
				const ref = c.lastOkAt ?? c.createdAt;
				const ageDays = ref ? Math.max(0, Math.floor((now - ref) / DAY_MS)) : null;
				return {
					...c,
					connectedAgeDays: ageDays,
					expiryReminder: ageDays !== null && ageDays >= OAUTH_EXPIRY_REMINDER_DAYS,
				};
			});
		return {
			sources,
			counts: store.all(
				"SELECT source,status,COUNT(*) AS count,SUM(size) AS bytes FROM gmail_item GROUP BY source,status",
			),
			exceptions: store.all(
				`SELECT g.source,g.remote_id AS remoteId,g.email_id AS emailId,g.status,
				 substr(e.subject,1,250) AS subject,e.from_addr AS sender,e.received_at AS receivedAt
				 FROM gmail_item g LEFT JOIN email e ON e.id=g.email_id
				 WHERE g.status IN ('oversize','review','unreadable','removed','local-edits','deleted-locally')
				 ORDER BY g.source,g.status,g.remote_id LIMIT 100`,
			),
			calendar,
		};
	}
	if (action.kind === "dismiss-exception") {
		return store.tx(() => {
			if (action.all) {
				const rows = store.all<{ n: number }>(
					`UPDATE gmail_item SET status='dismissed'
					 WHERE status IN ('oversize','review','unreadable','removed','local-edits','deleted-locally')
					 RETURNING 1 AS n`,
				);
				return { dismissed: rows.length };
			}
			if (!action.source || !action.remoteId) throw new Error("missing-exception-key");
			const rows = store.all<{ n: number }>(
				`UPDATE gmail_item SET status='dismissed'
				 WHERE source=? AND remote_id=?
				   AND status IN ('oversize','review','unreadable','removed','local-edits','deleted-locally')
				 RETURNING 1 AS n`,
				action.source,
				action.remoteId,
			);
			return { dismissed: rows.length };
		});
	}
	if (action.kind === "purge")
		return purgeSource(store, action.id, action.confirmation, action.generation);
	if (action.kind === "takeout") return takeout(store, env.BLOBS, action.raw);
	if (action.kind === "connect") {
		const { subject, purpose, clientId } = action.grant;
		const client = googleClient(env);
		if (
			!env.GOOGLE_TOKEN_KEY ||
			!client ||
			client.clientId !== clientId ||
			!subject ||
			!action.token
		)
			throw new Error("connection-changed");
		if (purpose === "calendar" || purpose === "calendar-write") {
			const email = action.email.trim().toLowerCase();
			const sealed = await sealUrl(env.GOOGLE_TOKEN_KEY, action.token);
			return store.tx(() => {
				const old = store.one<{ id: string }>(
					"SELECT id FROM cal_account WHERE google_sub=?",
					subject,
				);
				const named = store.one<{ id: string; google_sub: string | null }>(
					"SELECT id,google_sub FROM cal_account WHERE email=?",
					email,
				);
				if (named && (named.google_sub ? named.google_sub !== subject : Boolean(old)))
					throw new Error("unmatched-calendar-account");
				if (old) store.run("UPDATE cal_account SET email=? WHERE id=?", email, old.id);
				const id = saveAccount(store, email, sealed, Date.now());
				const write = purpose === "calendar-write";
				store.run(
					"UPDATE cal_account SET google_sub=?,google_can_write=? WHERE id=?",
					subject,
					Number(write),
					id,
				);
				for (const m of store.all<{ collection_id: string; mode: string }>(
					"SELECT collection_id,mode FROM google_cal_sync WHERE account_id=? AND (mode!='import-only' OR completed_at IS NULL)",
					id,
				)) {
					if (!write && m.mode === "two-way")
						store.run(
							"UPDATE google_cal_sync SET mode='read-only',binding=? WHERE collection_id=?",
							crypto.randomUUID(),
							m.collection_id,
						);
					triggerGoogleResync(store, m.collection_id);
				}
				store.change("Calendar", id, old ? "u" : "c");
				return { id };
			});
		}
		const sealed = await sealUrl(
			gmailKey(store, subject, clientId, env.GOOGLE_TOKEN_KEY),
			action.token,
		);
		return store.tx(() => {
			const existing = store.one<{ id: string }>(
				"SELECT id FROM gmail_source WHERE subject=?",
				subject,
			);
			const id = existing?.id ?? newId("gm");
			if (store.one("SELECT 1 FROM gmail_source WHERE id=? AND status='purging'", id))
				throw new Error("purge-active");
			const mode = purpose === "gmail-sync" ? "sync" : "once";
			const connectedAt = Date.now();
			store.run(
				`INSERT INTO gmail_source(id,subject,email,mode,status,last_ok) VALUES(?,?,?,?,'active',?)
 ON CONFLICT(id) DO UPDATE SET email=excluded.email,mode=excluded.mode,status='active',error=NULL,failures=0,last_ok=excluded.last_ok`,
				id,
				subject,
				action.email,
				mode,
				connectedAt,
			);
			clearGmailCache(store, id);
			store.run("INSERT OR REPLACE INTO gmail_secret(id,sealed) VALUES(?,?)", id, sealed);
			schedule(store, id);
			store.change("Setting", id, existing ? "u" : "c");
			return { id };
		});
	}
	return store.tx(() => {
		const { id, kind } = action;
		if (!store.one("SELECT 1 FROM gmail_source WHERE id=? AND status!='purging'", id))
			throw new Error("unknown-source");
		if (kind === "unlink") {
			invalidateSpamProfile(store);
			clearGmailCache(store, id);
			store.run("DELETE FROM gmail_secret WHERE id=?", id);
			store.run("UPDATE gmail_source SET status='unlinked',gen=gen+1,error=NULL WHERE id=?", id);
		} else if (kind === "pause") {
			store.run(
				"UPDATE gmail_source SET status='paused',gen=gen+1 WHERE id=? AND status='active'",
				id,
			);
		} else {
			if (!store.one("SELECT 1 FROM gmail_secret WHERE id=?", id)) throw new Error("reconnect");
			if (kind === "rescan")
				store.run(
					"UPDATE gmail_source SET phase='start',cursor=NULL,page=NULL,pending=NULL,labels_at=NULL WHERE id=?",
					id,
				);
			store.run("UPDATE gmail_source SET status='active',error=NULL,failures=0 WHERE id=?", id);
			schedule(store, id);
		}
		store.change("Setting", id, "u");
		return { id };
	});
}

// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../account/store";
import { type Fetcher, unsealUrl } from "../dav/feed";
import {
	type GoogleAccessTokenCache,
	getGoogleAccessToken,
	googleClient,
} from "../dav/google-sync";
import { MailcoreError } from "../mailcore";
import { readCapped } from "../util/body";
import { type Item, importRaw, labelName, MAX_RAW, priorItem, saveItem, updateItem } from "./items";
import { purgeBatch } from "./purge";

export type GoogleEnv = {
	BLOBS: R2Bucket;
	GOOGLE_OAUTH_CLIENT?: string;
	GOOGLE_TOKEN_KEY?: string;
};
type Source = {
	email: string;
	id: string;
	subject: string;
	gen: number;
	phase: string;
	mode: string;
	status: string;
	cursor: string | null;
	page: string | null;
	pending: string | null;
	inventory: number;
	labels_at: number | null;
	failures: number;
};
type Pending = { ids: string[]; page: string | null; cursor: string | null };
type Msg = { id: string; internalDate?: string; raw?: string; labelIds?: string[] };
type Event = { message: Msg };
type Page = {
	messages?: Msg[];
	history?: Array<{
		messages?: Msg[];
		messagesAdded?: Event[];
		messagesDeleted?: Event[];
		labelsAdded?: Event[];
		labelsRemoved?: Event[];
	}>;
	nextPageToken?: string;
	historyId?: string;
};
const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
const MAX_BATCH = 5;
const caches = new Map<string, { current: GoogleAccessTokenCache | null }>();

export function gmailKey(store: Store, subject: string, client: string, key: string) {
	return JSON.stringify(["gmail-v1", store.accountId, subject, client, key]);
}
export function schedule(store: Store, id: string, delay = 0) {
	const source = store.one<{ gen: number }>(
		"UPDATE gmail_source SET gen=gen+1 WHERE id=? RETURNING gen",
		id,
	);
	if (source) store.enqueueJob("gmail-sync", Date.now() + delay, { id, gen: source.gen });
}
export function purgeSource(
	store: Store,
	id: string,
	confirmation: string,
	generation: number,
	continuation = false,
) {
	return store.tx(() => {
		if (!store.one("SELECT 1 FROM gmail_source WHERE id=? AND gen=?", id, generation))
			throw new Error("source-changed");
		const result = purgeBatch(store, id, confirmation, continuation);
		if (result.more) {
			store.run("UPDATE gmail_source SET status='purging',phase='purge',error=NULL WHERE id=?", id);
			schedule(store, id, 500);
		}
		return result;
	});
}
export function decodeRaw(raw: string) {
	const binary = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
	const data = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
	return data;
}
export function clearGmailCache(store: Store, id: string) {
	const sealed = store.one<{ sealed: string }>(
		"SELECT sealed FROM gmail_secret WHERE id=?",
		id,
	)?.sealed;
	if (sealed) caches.delete(sealed);
}
function pageOf(response: Page, listing: boolean): Pending {
	const ids = new Set<string>();
	const add = (message: Msg) => {
		if (typeof message?.id !== "string" || !/^[-_A-Za-z0-9]{1,128}$/.test(message.id))
			throw new Error("bad-response");
		ids.add(message.id);
	};
	if (listing) {
		for (const m of response.messages ?? []) add(m);
		if (!response.messages && !response.nextPageToken && !("resultSizeEstimate" in response))
			throw new Error("bad-response");
	} else {
		if (!response.historyId || !/^\d+$/.test(response.historyId)) throw new Error("bad-response");
		for (const h of response.history ?? []) {
			for (const m of h.messages ?? []) add(m);
			for (const changes of [h.messagesAdded, h.messagesDeleted, h.labelsAdded, h.labelsRemoved])
				for (const row of changes ?? []) add(row.message);
		}
	}
	const result = {
		ids: [...ids],
		page: response.nextPageToken ?? null,
		cursor: response.historyId ?? null,
	};
	if (JSON.stringify(result).length > 500000) throw new Error("history-too-large");
	return result;
}

export async function runGmailJob(
	store: Store,
	env: GoogleEnv,
	payload: Record<string, unknown>,
	fetcher: Fetcher = (u, i) => fetch(u, i),
) {
	if (typeof payload.id !== "string" || typeof payload.gen !== "number") return;
	const id = payload.id;
	const s = store.one<Source>(
		"SELECT * FROM gmail_source WHERE id=? AND status IN ('active','purging') AND gen=?",
		id,
		payload.gen,
	);
	if (!s) return;
	if (s.status === "purging") {
		purgeSource(store, id, s.email, s.gen, true);
		return;
	}
	const current = () =>
		!!store.one("SELECT 1 FROM gmail_source WHERE id=? AND status='active' AND gen=?", id, s.gen);
	const commit = (fn: () => void) =>
		store.tx(() => {
			if (current()) fn();
		});
	const reset = () =>
		commit(() => {
			store.run(
				"UPDATE gmail_source SET phase='start',page=NULL,cursor=NULL,pending=NULL,labels_at=NULL,error='relisting' WHERE id=?",
				id,
			);
			schedule(store, id, 1000);
		});
	try {
		const key = env.GOOGLE_TOKEN_KEY;
		const client = googleClient(env);
		const secret = store.one<{ sealed: string }>(
			"SELECT sealed FROM gmail_secret WHERE id=?",
			id,
		)?.sealed;
		if (!key || !client || !secret) throw new Error("reconnect");
		if (s.phase === "sweep") {
			commit(() => {
				const missing = store.all<{ remote_id: string }>(
					"SELECT remote_id FROM gmail_item WHERE source=? AND inventory<? LIMIT 200",
					id,
					s.inventory,
				);
				for (const row of missing)
					store.run(
						"UPDATE gmail_item SET status='removed',inventory=? WHERE source=? AND remote_id=?",
						s.inventory,
						id,
						row.remote_id,
					);
				if (missing.length < 200)
					store.run("UPDATE gmail_source SET phase='history' WHERE id=?", id);
				schedule(store, id, 100);
			});
			return;
		}
		const refreshToken = await unsealUrl(gmailKey(store, s.subject, client.clientId, key), secret);
		if (!refreshToken) throw new Error("reconnect");
		if (caches.size >= 50) caches.clear();
		if (!current()) return;
		const cache = caches.get(secret) ?? { current: null };
		caches.set(secret, cache);
		const token = await getGoogleAccessToken({ ...client, refreshToken }, fetcher, cache);
		async function api<T>(path: string, large = false): Promise<T> {
			if (!current()) throw new Error("stale");
			const res = await fetcher(API + path, {
				method: "GET",
				headers: { authorization: `Bearer ${token}` },
				redirect: "manual",
				signal: AbortSignal.timeout(20000),
			});
			if (!res.ok) {
				if (res.status === 401) cache.current = null;
				throw new Error(`gmail-${res.status}`);
			}
			const body = await readCapped(
				res as unknown as Request,
				large ? Math.ceil((MAX_RAW * 4) / 3) + 65536 : 2000000,
			);
			if (body === null) throw new Error(large ? "size" : "response-too-large");
			return JSON.parse(new TextDecoder().decode(body)) as T;
		}
		let refreshed = false;
		async function refreshLabels() {
			refreshed = true;
			const result = await api<{ labels: { id: string; name: string; type: string }[] }>("labels");
			if (!Array.isArray(result.labels)) throw new Error("bad-response");
			commit(() => {
				for (const l of result.labels) if (l.type === "user") labelName(store, id, l.id, l.name);
				store.run("UPDATE gmail_source SET labels_at=? WHERE id=?", Date.now(), id);
			});
		}
		if (!s.labels_at || Date.now() - s.labels_at > 3600000) await refreshLabels();
		if (s.phase === "start") {
			const profile = await api<{ historyId: string }>("profile");
			if (!profile.historyId || !/^\d+$/.test(profile.historyId)) throw new Error("bad-response");
			commit(() => {
				store.run(
					"UPDATE gmail_source SET cursor=?,phase='list',inventory=inventory+1,page=NULL,pending=NULL,error=NULL,failures=0 WHERE id=?",
					profile.historyId,
					id,
				);
				schedule(store, id, 100);
			});
			return;
		}
		const listing = s.phase === "list";
		let pending: Pending;
		if (s.pending) pending = JSON.parse(s.pending) as Pending;
		else {
			const q = new URLSearchParams({ maxResults: "20" });
			if (s.page) q.set("pageToken", s.page);
			if (listing) q.set("includeSpamTrash", "true");
			else q.set("startHistoryId", s.cursor as string);
			try {
				pending = pageOf(await api<Page>((listing ? "messages?" : "history?") + q), listing);
			} catch (err) {
				if (
					err instanceof Error &&
					((err.message === "gmail-404" && !listing) ||
						(s.page && err.message === "gmail-400") ||
						err.message === "history-too-large")
				) {
					reset();
					return;
				}
				throw err;
			}
		}
		let processed = 0;
		for (const remoteId of pending.ids.slice(0, MAX_BATCH)) {
			const old = priorItem(store, id, remoteId);
			const item: Item = { source: id, inventory: s.inventory, remoteId, labels: [] };
			let m: Msg;
			try {
				m = await api<Msg>(
					"messages/" +
						encodeURIComponent(remoteId) +
						(old?.email_id ? "?format=minimal" : "?format=raw"),
					!old?.email_id,
				);
			} catch (err) {
				const code = err instanceof Error ? err.message : "";
				if (code !== "gmail-404" && code !== "size") throw err;
				commit(() => {
					if (code === "gmail-404")
						store.run(
							"UPDATE gmail_item SET status='removed',inventory=? WHERE source=? AND remote_id=?",
							s.inventory,
							id,
							remoteId,
						);
					else saveItem(store, item, "oversize", null, null, 0);
				});
				processed++;
				continue;
			}
			if (
				m.id !== remoteId ||
				(m.labelIds !== undefined &&
					(!Array.isArray(m.labelIds) || m.labelIds.some((v) => typeof v !== "string")))
			)
				throw new Error("bad-response");
			item.labels = m.labelIds ?? [];
			if (
				!refreshed &&
				item.labels.some(
					(label) =>
						label.startsWith("Label_") &&
						!store.one("SELECT 1 FROM gmail_label WHERE source=? AND label=?", id, label),
				)
			)
				await refreshLabels();
			if (old?.email_id) commit(() => updateItem(store, item, old));
			else {
				if (!m.raw || !m.internalDate || !Number.isSafeInteger(Number(m.internalDate)))
					throw new Error("bad-response");
				const raw = decodeRaw(m.raw);
				if (raw.length > MAX_RAW)
					commit(() => saveItem(store, item, "oversize", null, null, raw.length));
				else {
					try {
						await importRaw(store, env.BLOBS, item, raw, Number(m.internalDate), current);
					} catch (error) {
						if (!(error instanceof MailcoreError) || error.message === "allocation failed")
							throw error;
						commit(() => saveItem(store, item, "unreadable", null, null, raw.length));
					}
				}
			}
			processed++;
		}
		pending.ids.splice(0, processed);
		commit(() => {
			store.run("UPDATE gmail_source SET error=NULL,failures=0 WHERE id=?", id);
			if (pending.ids.length)
				store.run("UPDATE gmail_source SET pending=? WHERE id=?", JSON.stringify(pending), id);
			else if (pending.page)
				store.run("UPDATE gmail_source SET page=?,pending=NULL WHERE id=?", pending.page, id);
			else if (listing)
				store.run("UPDATE gmail_source SET phase='sweep',page=NULL,pending=NULL WHERE id=?", id);
			else {
				store.run(
					"UPDATE gmail_source SET cursor=?,page=NULL,pending=NULL,last_ok=? WHERE id=?",
					pending.cursor,
					Date.now(),
					id,
				);
				if (s.mode === "once") {
					store.run("UPDATE gmail_source SET status='complete' WHERE id=?", id);
					store.run("DELETE FROM gmail_secret WHERE id=?", id);
					caches.delete(secret);
					return;
				}
				schedule(store, id, 300000);
				return;
			}
			schedule(store, id, Math.max(250, processed * 850));
		});
	} catch (err) {
		// Only stable error codes reach the UI and the journal.
		const msg = err instanceof Error ? err.message : "";
		const reconnect = msg === "reconnect" || /^oauth-http-40[01]$/.test(msg);
		const code = reconnect
			? "reconnect"
			: /^(gmail-\d{3}|bad-response|response-too-large|label-apply)$/.test(msg)
				? msg
				: "sync-failed";
		commit(() => {
			store.run(
				"UPDATE gmail_source SET error=?,failures=failures+1,status=? WHERE id=?",
				code,
				reconnect ? "reconnect" : "active",
				id,
			);
			if (!reconnect) schedule(store, id, Math.min(3600000, 30000 * 2 ** Math.min(7, s.failures)));
		});
	}
}

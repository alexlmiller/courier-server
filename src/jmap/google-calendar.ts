// SPDX-License-Identifier: AGPL-3.0-only
// Management layer for server-native Google Calendar import & two-way sync:
// shared by JMAP (`GoogleCalendarSync/*`) and `/admin/api/google-calendar`.
import type { Store } from "../account/store";
import {
	calendarZoneKey,
	DEFAULT_GOOGLE_INTERVAL_MINUTES,
	type GoogleSyncMode,
	type GoogleSyncRow,
	MAX_GOOGLE_INTERVAL_MINUTES,
	MIN_GOOGLE_INTERVAL_MINUTES,
	providerCalendarId,
	scheduleGooglePull,
} from "../dav/google-sync";
import { DavHandler } from "../dav/handler";

export interface GoogleCalendarSyncView {
	collectionId: string;
	calendarSlug: string;
	calendarHref: string;
	name: string;
	color: string | null;
	googleCalendarId: string;
	/** The connected account (`CalendarAccount.id`), or null for secret GOOGLE_CALENDAR_OAUTH. */
	accountId: string | null;
	mode: GoogleSyncMode;
	intervalMinutes: number;
	syncedCount: number;
	inProgress: boolean;
	lastAttemptAt: string | null;
	lastSuccessAt: string | null;
	completedAt: string | null;
	lastError: string | null;
}

export interface UpsertGoogleSyncInput {
	googleCalendarId: string;
	mode: GoogleSyncMode;
	/** The connected account to read and write as. Omitted keeps the mirror's account. */
	accountId?: string;
	calendarSlug?: string;
	name?: string;
	color?: string | null;
	intervalMinutes?: number;
}

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function validMode(m: unknown): m is GoogleSyncMode {
	return m === "import-only" || m === "read-only" || m === "two-way";
}

function validInterval(v: unknown): number {
	if (typeof v !== "number" || !Number.isInteger(v)) return DEFAULT_GOOGLE_INTERVAL_MINUTES;
	return Math.max(MIN_GOOGLE_INTERVAL_MINUTES, Math.min(MAX_GOOGLE_INTERVAL_MINUTES, v));
}

export function listGoogleSyncs(store: Store): GoogleCalendarSyncView[] {
	const rows = store.all<
		GoogleSyncRow & { slug: string; display_name: string; color: string | null }
	>(
		`SELECT g.*, c.slug, c.display_name, c.color
		 FROM google_cal_sync g
		 JOIN dav_collection c ON c.id = g.collection_id
		 ORDER BY c.slug`,
	);
	return rows.map((r) => ({
		collectionId: r.collection_id,
		calendarSlug: r.slug,
		calendarHref: `/dav/calendars/${encodeURIComponent(store.accountId)}/${encodeURIComponent(r.slug)}/`,
		name: r.display_name,
		color: r.color,
		googleCalendarId: providerCalendarId(r.google_calendar_id, r.account_id),
		accountId: r.account_id,
		mode: r.mode,
		intervalMinutes: r.interval_minutes,
		syncedCount: r.synced_count,
		inProgress: Boolean(r.next_page_token || (r.last_success_at === null && r.last_error === null)),
		lastAttemptAt: iso(r.last_attempt_at),
		lastSuccessAt: iso(r.last_success_at),
		completedAt: iso(r.completed_at),
		lastError: r.last_error,
	}));
}

/**
 * Links or updates a Google Calendar sync on a writable CalDAV collection, renaming/creating
 * the collection as requested, and queues an immediate pull job. Call inside a tx or standalone.
 */
export function upsertGoogleSync(
	store: Store,
	addresses: string[],
	input: UpsertGoogleSyncInput,
): GoogleCalendarSyncView {
	const requested = input.googleCalendarId.trim();
	if (!requested || requested.length > 300 || requested.startsWith("primary:")) {
		throw new Error("googleCalendarId is required");
	}
	if (!validMode(input.mode)) {
		throw new Error("mode must be import-only, read-only or two-way");
	}
	const color =
		input.color && /^#[0-9A-Fa-f]{6}$/.test(input.color.trim()) ? input.color.trim() : null;
	const intervalMinutes = validInterval(input.intervalMinutes);
	const defaultSlug =
		requested === "primary" && input.accountId ? `primary-${input.accountId}` : requested;
	const slug = (input.calendarSlug?.trim() || defaultSlug)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	if (!slug) throw new Error("invalid calendarSlug");
	const displayName = input.name?.trim() || slug;

	const collectionId = store.tx(() => {
		const dav = new DavHandler(store, store.accountId, addresses);
		const col = dav.ensureGoogleCollection(slug, displayName, color);
		if (!col) throw new Error("too many calendars");
		const existing = store.one<GoogleSyncRow>(
			"SELECT * FROM google_cal_sync WHERE collection_id = ?",
			col.id,
		);
		const accountId = input.accountId ?? existing?.account_id ?? null;
		const connected = accountId
			? store.one<{ email: string }>("SELECT email FROM cal_account WHERE id = ?", accountId)
			: null;
		if (accountId && !connected) throw new Error("accountId is not a connected account");
		const primary = requested === "primary" && connected;
		const legacy = existing?.google_calendar_id === "primary" && existing.account_id === accountId;
		const googleCalendarId = primary && !legacy ? `primary:${accountId}` : requested;
		// Keep explicit calendar IDs unique, including a primary previously selected by address.
		// Earlier mirrors may still store the literal "primary".
		if (
			store.one(
				"SELECT 1 FROM google_cal_sync g LEFT JOIN cal_account a ON a.id=g.account_id " +
					"WHERE g.collection_id != ? AND (g.google_calendar_id = ? OR " +
					"CASE WHEN g.google_calendar_id IN ('primary','primary:' || g.account_id) THEN a.email ELSE g.google_calendar_id END = ?)",
				col.id,
				googleCalendarId,
				primary ? primary.email : requested,
			)
		)
			throw new Error("this Google calendar is already linked to another calendar");
		if (store.policy.requireGoogleAccount && (!accountId || store.policy.shared))
			throw new Error("Choose a Google account linked to your personal mailbox.");
		if (
			input.mode === "two-way" &&
			accountId &&
			!store.one("SELECT 1 FROM cal_account WHERE id=? AND google_can_write=1", accountId)
		)
			throw new Error("Connect this account with Google Calendar write access first");
		if (existing) {
			const resetCursor =
				existing.google_calendar_id !== googleCalendarId || existing.account_id !== accountId;
			store.run(
				`UPDATE google_cal_sync
				 SET google_calendar_id = ?, account_id = ?, mode = ?, interval_minutes = ?,
				     sync_token = CASE WHEN ? THEN NULL ELSE sync_token END,
				     next_page_token = CASE WHEN ? THEN NULL ELSE next_page_token END,
				     completed_at = NULL, last_error = NULL, wait_minutes = 0
				 WHERE collection_id = ?`,
				googleCalendarId,
				accountId,
				input.mode,
				intervalMinutes,
				resetCursor ? 1 : 0,
				resetCursor ? 1 : 0,
				col.id,
			);
			if (resetCursor) {
				store.run("DELETE FROM meta WHERE key = ?", calendarZoneKey(col.id));
				store.run("DELETE FROM google_cal_item WHERE collection_id = ?", col.id);
			}
		} else {
			store.run(
				`INSERT INTO google_cal_sync (collection_id, google_calendar_id, account_id, mode, interval_minutes)
				 VALUES (?, ?, ?, ?, ?)`,
				col.id,
				googleCalendarId,
				accountId,
				input.mode,
				intervalMinutes,
			);
		}
		// Pull generations change on every page. A push binding changes only on relink.
		if (
			!existing ||
			existing.google_calendar_id !== googleCalendarId ||
			existing.account_id !== accountId ||
			existing.mode !== input.mode
		) {
			store.run(
				"UPDATE google_cal_sync SET binding=? WHERE collection_id=?",
				crypto.randomUUID(),
				col.id,
			);
		}
		scheduleGooglePull(store, col.id, Date.now());
		return col.id;
	});

	const view = listGoogleSyncs(store).find((v) => v.collectionId === collectionId);
	if (!view) throw new Error("failed to create google calendar sync");
	return view;
}

/** Triggers a pull now; when `full` is true, clears `sync_token` to re-walk the entire calendar. */
export function triggerGoogleResync(
	store: Store,
	collectionId: string,
	full = false,
): GoogleCalendarSyncView | null {
	const found = store.one<GoogleSyncRow>(
		"SELECT * FROM google_cal_sync WHERE collection_id = ?",
		collectionId,
	);
	if (!found) return null;
	store.tx(() => {
		if (full) {
			store.run(
				"UPDATE google_cal_sync SET sync_token = NULL, next_page_token = NULL, completed_at = NULL, last_error = NULL, wait_minutes = 0 WHERE collection_id = ?",
				collectionId,
			);
		} else {
			store.run(
				"UPDATE google_cal_sync SET completed_at = NULL, last_error = NULL, wait_minutes = 0 WHERE collection_id = ?",
				collectionId,
			);
		}
		scheduleGooglePull(store, collectionId, Date.now());
	});
	return listGoogleSyncs(store).find((v) => v.collectionId === collectionId) ?? null;
}

/** Unlinks a Google Calendar sync while preserving the local calendar and its events. */
export function deleteGoogleSync(store: Store, collectionId: string): boolean {
	const found = store.one<{ collection_id: string }>(
		"SELECT collection_id FROM google_cal_sync WHERE collection_id = ?",
		collectionId,
	);
	if (!found) return false;
	store.tx(() => {
		store.run("DELETE FROM google_cal_item WHERE collection_id = ?", collectionId);
		store.run("DELETE FROM google_cal_sync WHERE collection_id = ?", collectionId);
		store.run("DELETE FROM meta WHERE key = ?", calendarZoneKey(collectionId));
	});
	return true;
}

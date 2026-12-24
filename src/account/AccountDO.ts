// SPDX-License-Identifier: AGPL-3.0-only

import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { ownerTokenHash, type Session, unauthorized } from "../auth";
import {
	type BackupEpochSummary,
	listBackupEpochs,
	loadLatestCheckpoint,
	snapshotCheckpoint,
	tableDigest,
	wipe,
	writeCheckpoint,
} from "../backup/checkpoint";
import { applyJournal, getState, maxJournalId, setState, shipJournal } from "../backup/journal";
import { recordCutover } from "../backup/sign";
import { withoutCopies } from "../dav/dedup";
import { feedUrl, sealUrl, unsealUrl } from "../dav/feed";
import { type Block, busyBlocks, freeGaps } from "../dav/free";
import {
	GOOGLE_CALENDAR_API,
	type GoogleAccessTokenCache,
	type GoogleOAuthConfig,
	type GoogleSyncDeps,
	googleClient,
	googleTokenFor,
	recoverGooglePush,
	runGoogleCalPull,
	runGoogleCalPush,
	sweepMissing,
} from "../dav/google-sync";
import {
	BOUNDS_VERSION,
	DavHandler,
	type DavRequest,
	type DavResponse,
	rebuildBounds,
} from "../dav/handler";
import { holdAll, runHold } from "../dav/hold";
import { runImipIn, runItipOut } from "../dav/imip";
import { applyRule, type RuleRow } from "../dav/sync-rules";
import { nextCheck, scheduleRule } from "../dav/sync-touch";
import { extractVCardEmails } from "../dav/vcard";
import { type GoogleAction, googleAction, runGmailJob } from "../google/account";
import { readActivity } from "../household/activity-log";
import { readMailboxHealth } from "../household/health";
import { directory, household, keyFor, preferenceKeys } from "../household/model";
import { mailbox, scope } from "../household/runtime";
import { contentHash, duplicateWindowMs } from "../ingest/dedupe";
import type { IngestMessage } from "../ingest/types";
import { type Actor, actorId, recordAudit } from "../jmap/audit";
import {
	type CalendarAccountView,
	listAccounts,
	listRules,
	listSyncCalendars,
	type SyncCalendar,
	type SyncRuleView,
	saveAccount,
	trimSyncLog,
} from "../jmap/calendar-sync";
import { destroyGrantDevices, destroyOrphanDevices } from "../jmap/devices";
import { type JmapRequest, runRequest, validateRequest } from "../jmap/dispatch";
import { feedUrlsIn, runFeed } from "../jmap/feeds";
import {
	deleteGoogleSync,
	type GoogleCalendarSyncView,
	listGoogleSyncs,
	triggerGoogleResync,
	type UpsertGoogleSyncInput,
	upsertGoogleSync,
} from "../jmap/google-calendar";
import {
	backfillFilenames,
	ensureDefaultMailboxes,
	indexEmail,
	insertEmail,
	knownBlob,
	mailboxByRole,
	sentRecipients,
} from "../jmap/mail";
import { findObjects } from "../jmap/objects";
import { type Args, CORE_LIMITS, RequestError } from "../jmap/protocol";
import { onNewMessage, runUnsnooze } from "../jmap/snooze";
import {
	type BlockResult,
	blockSenders,
	DEFAULT_RETENTION_DAYS,
	ingestVerdict,
	ownAddresses,
	RETENTION_KEY,
} from "../jmap/spam";
import { ensureIdentities, type OutboxRow, type SubmissionContext } from "../jmap/submission";
import {
	getVacationResponse,
	maybeEnqueueVacationReply,
	runVacationReply,
	type VacationReplyPayload,
	type VacationResponse,
} from "../jmap/vacation";
import { MailcoreError, type ParsedEmail, parseEmail } from "../mailcore";
import {
	type AssertionInput,
	type ChallengePurpose,
	consentDigest,
	deletePasskey,
	listPasskeys,
	newChallenge,
	PasskeyError,
	type PasskeyInfo,
	type RegistrationInput,
	type RelyingParty,
	registerPasskey,
	verifyPasskey,
} from "../passkeys";
import { type AlertResult, apnsConfig, runAlert, type SharedAlert } from "../push/alert";
import {
	alertMinutes,
	EVENT_ALERTS_VERSION,
	rebuildEventAlerts,
	runEventAlert,
	runEventSnooze,
} from "../push/event";
import { type LoginAnchor, loginAnchors } from "../push/links";
import {
	alertReason,
	override,
	SENDER_OVERRIDES_KEY,
	senderOf,
	wantsEveryAlert,
} from "../push/policy";
import { notifySharedDevices } from "../push/shared";
import { recordOpen, trackingHost } from "../tracking";
import {
	activeSplits,
	type ClassificationLogEntry,
	DEFAULT_TRIAGE_AI_MODEL,
	dailyAiBudgetUsed,
	expireLoginEmail,
	generateMarketingDigest,
	IMPORTANT,
	isMarketingDigestDue,
	LOGIN_EXPIRE_MS,
	recentClassifications,
	recordTriage,
	runTriage,
	runTriageClassify,
	runTriageEmbed,
	SERVER_SPLITS_KEY,
	type SplitDef,
	splitsVersion,
	type TriageClassifyPayload,
	type TriageEmbedPayload,
	upsertTriage,
} from "../triage";
import { DEFAULT_DIGEST_HOUR_UTC, MARKETING_DIGEST_HOUR_KEY } from "../triage/digest";
import {
	ACTIVE_INBOX,
	enableImportedContext,
	inboxCandidate,
	inboxCutoff,
	refreshRollupPage,
} from "../triage/inbox";
import { noteDelivery } from "../triage/learning";
import { saveOrder } from "../triage/orders";
import { RULES_VERSION } from "../triage/rules";
import { collectPrivateDomains } from "../triage/semantic";
import { sweepIgnored } from "../triage/signals";
import { STARTER_VERSION, starterPresets } from "../triage/splits";
import {
	runTriageTrain,
	TRAIN_DAILY_MS,
	type TrainPayload,
	type TrainRunResult,
} from "../triage/train";
import {
	courierAi,
	decisionStatus,
	gatewayPaused,
	HOSTED_PROCESSING_KEY,
	hostedProcessingAllowed,
	hostedProcessingAvailable,
} from "../triage/workers-ai";
import { newId, sha256Hex, ulid } from "../util/ids";
import {
	awaitDelete,
	type BlobDownloadSpec,
	blobKey,
	leafPartRange,
	rawKey,
	readBlob,
	receiptBlobId,
	receiptKey,
	splitPartBlobId,
} from "./blobs";
import {
	applyDeliveryEvent,
	applyInboundBounce,
	type DeliveryEventInput,
	parseInbound,
} from "./bounces";
import {
	ALERT_MINUTES_KEY,
	bundleIds,
	SEND_AS_KEY,
	SMTP_ROUTES_KEY,
	SMTP_SECRET_NAME,
	sendAs,
	smtpRoutes,
} from "./config";
import { type GcContinuation, type GcResult, runGc } from "./gc";
import { HYBRID_KEY, hybridEnabled } from "./hybrid";
import { queueSpamTraining, trainSpam } from "./hybrid-train";
import { migrate } from "./migrations";
import { reconcile, runSend, runSentCopy } from "./outbound";
import {
	applyPostTriageNewsletterRouting,
	matchRoutingRule,
	ROUTING_RULES_KEY,
	type RouteForwardPayload,
	type RoutingRule,
	routingRules,
	runRouteForward,
} from "./routing";
import { SMTP_DEADLINE_MS, type SmtpRoute, type SmtpSocket, smtpVerify } from "./smtp";
import {
	createSmtpServer as createSmtpServerRow,
	deleteSmtpServer as deleteSmtpServerRow,
	type EnvSmtpServerView,
	getSmtpServer,
	listEnvSmtpSecrets,
	listSmtpServers,
	parseSmtpServerRef,
	recordSmtpTest,
	resolveSmtpServer,
	type SmtpServerView,
	updateSmtpServer as updateSmtpServerRow,
	validateSmtpServerInput,
} from "./smtp-servers";
import { importedAuthResults } from "./spam";
import { type DataType, Store } from "./store";
import { accountStub, namedStub, objectName, sendSharedState } from "./stub";

/**
 * A send that was in transport when the object was fenced (fence()): its attempt and that
 * attempt's result on the fenced object, null while it is still in transport there.
 */
export type InTransport = {
	submissionId: string;
	attemptId: string;
	result: string | null;
};

/**
 * A submission not yet sent (or whose send is in transport or unknown) that a fencing object
 * hands over: the target holds it.
 */
export type HandedSubmission = {
	id: string;
	emailId: string;
	identityId: string;
	/** The snapshot: the MIME blob the send reads (R2 is shared by both objects). */
	blobId: string;
	envelope: string;
	threadId: string;
	sendAt: number;
	createdAt: number;
	idempotencyKey: string | null;
	track: number;
	trackingToken: string | null;
	error: string | null;
	recipients: {
		rcpt: string;
		state: string;
		smtpReply: string | null;
		updatedAt: number;
	}[];
};

/** What a fencing object hands to the object that takes over (acceptHandoffState()). */
export type HandoffState = {
	revoked: { grantId: string; revokedAt: number }[];
	idempotency: {
		key: string;
		submissionId: string;
		threadId: string;
		sendAt: number;
		createdAt: number;
	}[];
	submissions?: HandedSubmission[];
};

/**
 * What fence() returns: the sends in transport when it began, and the submissions it handed to
 * the target to hold.
 */
export type FenceResult = { sending: InTransport[]; handedOver: string[] };

/**
 * A forwarded call came back to an object it already passed, or passed too many: retryable, as the
 * rollback that fenced the objects to each other finishes (handoffHop()).
 */
class HandoffCycle extends Error {
	constructor(path: string[], next: string) {
		super(
			`handoff loop: ${[...path, next].join(" -> ")} are fenced to each other (a rollback is running); retry`,
		);
	}
}

/** A receipt that could not be ingested, not yet alerted. */
export type ReceiptProblem = {
	receiptId: string;
	error: string | null;
	receivedAt: number;
};

/**
 * An accepted submission whose Sent copy job died: the message went out, but Sent has no copy.
 * Kept, with its snapshot blob, until the copy is written or the operator discards it.
 */
export type SentCopyProblem = {
	submissionId: string;
	/** Destroyed by the client: kept only for the copy. */
	hidden: boolean;
	acceptedAt: number | null;
	error: string | null;
	/** The newest dead job: a problem is alerted again when a newer one dies (meta `sentcopy_alerted:<id>`). */
	jobId: number;
};

/** A shadow forward that failed or whose outcome was never recorded. */
export type ForwardProblem = {
	receiptId: string;
	state: "failed" | "unknown";
	forwardTo: string | null;
	receivedAt: number;
	mailFrom: string;
	alertedAt: number | null;
};

export interface ReceiptRecord {
	receiptId: string;
	accountId: string;
	receivedAt: number;
	mailFrom: string;
	rcptTo: string;
	source: string;
	rawKey: string;
	size: number;
	sha256: string;
	authResults: string | null;
	forwardTo: string | null;
}

/** Bounded CPU time for one alarm run. */
const FEEDBACK_PER_HOUR = 10;
const JOB_BUDGET_MS = 25_000;
/** Whether a calendar row's bounds predate BOUNDS_VERSION (the one argument). */
const STALE_BOUNDS = `SELECT 1 AS x FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
	WHERE c.kind = 'calendar' AND o.bounds_v < ? LIMIT 1`;
const RECEIPT_SWEEP_AFTER_MS = 10 * 60 * 1000;
/** A re-enqueued receipt gets this long (the queue's own retries) before the next re-enqueue. */
const RECEIPT_SWEEP_COOLDOWN_MS = 30 * 60_000;
/** Re-enqueues before a receipt that never ingests is marked failed and alerted. */
const RECEIPT_MAX_SWEEPS = 6;
/** The replica's newest checkpoint may lag the journal this long before the watchdog alerts. */
const REPLICA_STALE_MS = 48 * 60 * 60_000;
/** Wall time one reindex job may spend before it continues in a new job. */
const REINDEX_BUDGET_MS = 10_000;
/** Wall time and batch size for one re-triage job run. */
const RETRIAGE_BUDGET_MS = 10_000;
const RETRIAGE_BATCH = 200;
const TRIAGE_VERSION_META = "triage_rules_version";
/** Close code for sockets of an object that stops serving (RFC 6455 section 7.4.1, Service Restart). */
const WS_CLOSE_FENCED = 1012;
/** How long fence() waits for sends in transport: the SMTP deadline, plus QUIT. */
const FENCE_SEND_WAIT_MS = SMTP_DEADLINE_MS + 10_000;
/** How long fence() waits for admitted JMAP requests that may write before it gives up. */
const FENCE_DRAIN_MS = 30_000;
/** Idempotency ledger rows fence() hands over per call. */
const HANDOFF_BATCH = 1_000;
/** handoff_progress written by this release (handOver()). */
const HANDOFF_PROGRESS_V = 2;
/**
 * A generation's handoff progress: the ledger floor (null: nothing to hand over; absent: not read
 * yet) and the last key handed over.
 */
type Progress = {
	v: number;
	gen: string;
	since: number | null;
	at: [number, string] | null;
};
/** Submissions fence() hands over per call (each carries up to 50 recipients). */
const HANDOFF_SUBMISSION_BATCH = 100;
/** Most objects a forwarded grant check, revocation or forward outcome passes through. */
const MAX_HANDOFF_HOPS = 4;
/** A shadow forward still pending this long is `unknown`: the worker died before recording it. */
const FORWARD_UNKNOWN_AFTER_MS = 5 * 60 * 1000;
// The only state visible through shared mail. Notes also advance Email.
const SHARED_PUSH_TYPES: DataType[] = ["Mailbox", "Thread", "Email", "Identity", "EmailSubmission"];
const PUSH_TYPES: DataType[] = [
	...SHARED_PUSH_TYPES,
	"ThreadNote",
	"AuditEntry",
	"Setting",
	"Snooze",
	"PushDevice",
	"AddressBook",
	"ContactCard",
	"Calendar",
	"CalendarEvent",
	"ReplyOwed",
	"TriageCorrection",
	"TriageSuggestion",
	"TriageReport",
	"MarketingDigest",
	"TrackingEvent",
	"SpamRule",
	"CalendarFeed",
	"VacationResponse",
];

type WsAttachment = {
	push: boolean;
	types: string[] | null;
	actor: Actor;
	session?: Session;
	/** Unix ms the socket was accepted; absent on sockets accepted before it was recorded. */
	openedAt?: number;
};

/**
 * A grant missing from the provider's list is treated as revoked only for sockets and
 * PushDevices older than this, so a grant written moments ago that the list doesn't show yet
 * (OAUTH_KV propagation) is never taken for a revoked one.
 */
export const GRANT_RECONCILE_GRACE_MS = 10 * 60_000;

/** Policy violation: the token behind the socket expired or its grant was revoked. */
const WS_CLOSE_AUTH = 1008;

/** The live object takes its first checkpoint synchronously, so only while it is small. */
const SNAPSHOT_LIMIT_BYTES = 64 * 1024 * 1024;
const CHECKPOINT_EVERY_MS = 24 * 60 * 60_000;
const EXPEDITE_MS = 15_000;
const REINDEX_BATCH = 100;
/** R2 read attempts per email before reindexing skips it, and the delay unit between them. */
const REINDEX_TRIES = 5;
const REINDEX_RETRY_MS = 60_000;
/** Receipts this much older than the newest restored one are checked for re-drive. */
const REDRIVE_MARGIN_MS = 60 * 60_000;
const DELETED_RETRY_HOLD = "Possible earlier copy of a deleted delivery. Retry only to recover it.";

export interface ReplicaStatus {
	epoch: string;
	applied: number;
	checkpoint: number;
	checkpointAt: number;
}

export interface BackupStatus {
	epoch: string | null;
	mode?: string;
	pendingJournalRows: number;
	databaseSize: number;
	digest?: Record<string, string>;
	[key: string]: string | number | null | undefined | Record<string, string>;
}

export interface RestoreOptions {
	/** This object's name, so it can find its own replica once routed. */
	self: string;
	/** Epoch to restore from. */
	epoch: string;
	/** Journal id to stop at. Default: everything shipped. */
	upTo?: number;
	/** false loads state only (for drills that compare digests). Default true. */
	finalize?: boolean;
}

export interface RestoreReport {
	sourceEpoch: string;
	checkpoint: number;
	applied: number;
	/** Metadata changes after this time may be missing, including deletions (RPO). */
	changesAfter: string;
	epoch?: string;
	held?: string[];
	redriven?: string[];
}

type RetiredToken = { tokenId: string; accessClientId: string; agent?: string };

/**
 * One active writer per mailbox. All changes go through its store and
 * change log.
 */
export class AccountDO extends DurableObject<Env> {
	private readonly base: Env;
	private directoryVersion = 0;
	private shared = false;
	private async refreshMailbox(id: string) {
		const runtime = await directory(this.base).runtime(id);
		if (runtime.version > this.directoryVersion) {
			const env = await scope(this.base, runtime);
			if (runtime.version > this.directoryVersion) {
				this.env = env;
				this.shared = runtime.shared;
				this.directoryVersion = runtime.version;
				this.googleTokenCaches.clear();
				if (this.storeCache && !this.mode())
					this.storeCache.tx(() => ensureIdentities(this.store, this.allowedSenders()));
			}
		}
		const cutoff = runtime.revokedBefore ?? 0;
		// Keep this cursor independent of socket cleanup. A writer may already
		// have seen the suspension before it supported provider revocation.
		if (cutoff > (this.ctx.storage.kv.get<number>("accessCutoff") ?? 0) && !this.mode()) {
			this.store.tx(() => {
				for (const { client_id } of this.store.all<{ client_id: string }>(
					"SELECT client_id FROM device_access_token WHERE created_at <= ?",
					cutoff,
				))
					this.retireDevice(client_id);
				for (const { id } of this.store.all<{ id: string }>(
					"SELECT id FROM agent_key WHERE revoked_at IS NULL AND created_at <= ?",
					cutoff,
				))
					this.retireAgent(id);
				this.ctx.storage.kv.put("accessCutoff", cutoff);
			});
		}
		if (cutoff > (this.ctx.storage.kv.get<number>("revokedBefore") ?? 0) && !this.mode()) {
			// Catch a suspend/resume even if this object slept through the suspension.
			for (const ws of this.ctx.getWebSockets()) ws.close(1008, "Account suspended");
			destroyOrphanDevices(this.store, new Set(), cutoff);
			this.ctx.storage.kv.put("revokedBefore", cutoff);
		} else if (!runtime.active) {
			for (const ws of this.ctx.getWebSockets()) ws.close(1008, "Account suspended");
		}
		return runtime.active;
	}
	// Never fall back to the installation's ACCOUNT_ID for an unbound wake.
	private async refreshBoundMailbox() {
		const id = this.env.ALLOWED_ACCOUNT;
		return !!id && this.refreshMailbox(id);
	}
	// A suspended account cannot use configureMailbox. Refresh any already
	// configured writer immediately to close its open sessions.
	async suspensionChanged() {
		if (!household(this.base)) throw new Error("Households disabled");
		const id = this.ctx.storage.kv.get<string>("account");
		if (id) await this.refreshMailbox(id);
	}
	async configureMailbox(id: string, name: string) {
		if (!household(this.base)) throw new Error("Households disabled");
		if (!this.base.ACCOUNT.idFromName(`${this.base.INSTANCE_ID}:${id}:${name}`).equals(this.ctx.id))
			throw new Error("Mailbox identity mismatch");
		const previous = this.ctx.storage.kv.get<string>("account");
		if (previous && previous !== id) throw new Error("Mailbox already assigned");
		if (!(await this.refreshMailbox(id))) throw new Error("Mailbox suspended");
		if (!previous) this.ctx.storage.kv.put("account", id);
	}
	async sharedActivity(after: number, before?: number) {
		this.requireLive(true);
		if (!this.shared) throw new Error("Activity requires a shared mailbox");
		return readActivity(this.store, after, before);
	}
	/** A shared mailbox has no device registrations of its own. Each member's
	 * personal AccountDO handles the devices and grants belonging to that person. */
	private async notifyMembers(message: SharedAlert): Promise<AlertResult> {
		const result = { sent: 0, removed: 0, failed: 0 };
		if (!this.shared || !household(this.base)) return result;
		const members = await directory(this.base).sharedAlertMembers(this.store.accountId);
		const sends = await Promise.allSettled(
			members.map(async ({ id, epoch }) => {
				const personal = await mailbox(this.base, id);
				return accountStub(personal).sharedMailAlert(message, epoch);
			}),
		);
		for (const send of sends) {
			if (send.status === "rejected") result.failed++;
			else {
				result.sent += send.value.sent;
				result.removed += send.value.removed;
				result.failed += send.value.failed;
			}
		}
		return result;
	}
	async sharedMailAlert(message: SharedAlert, epoch: number): Promise<AlertResult> {
		const none = { sent: 0, removed: 0, failed: 0 };
		const accountId = message.payload.accountId;
		if (!household(this.base) || this.shared || typeof accountId !== "string") return none;
		const member = await directory(this.base).sharedAlertMember(accountId, this.store.accountId);
		if (!member || member.epoch !== epoch || member.object !== this.env.ACCOUNT_OBJECT) return none;
		this.requireLive();
		const cfg = apnsConfig(this.env);
		if (!cfg) return none;
		try {
			return await notifySharedDevices(
				this.store.guarded(() => this.requireLive()),
				cfg,
				accountId,
				epoch,
				message,
			);
		} finally {
			this.broadcast();
		}
	}
	async mailboxHealth() {
		this.requireLive();
		return readMailboxHealth(this.store, this.ctx.storage.sql.databaseSize);
	}
	async monitoringCounts() {
		this.requireLive();
		return {
			health: readMailboxHealth(this.store, this.ctx.storage.sql.databaseSize),
			forwardProblems: this.forwardProblems(false).length,
			sentCopyProblems: this.sentCopyProblems().length,
		};
	}
	async mailboxHealthDetail() {
		this.requireLive();
		const counts = readMailboxHealth(this.store, this.ctx.storage.sql.databaseSize);
		const unknownForwards =
			this.store.one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM route_delivery WHERE status='unknown' AND dismissed_at IS NULL",
			)?.n ?? 0;
		const sql = this.ctx.storage.sql;
		const latestEpoch =
			sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").toArray()[0]
				?.value ?? null;
		const ckptAt = Number(getState(sql, "last_checkpoint_at") ?? 0);
		const replicaAt = Number(getState(sql, "replica_ok_at") ?? 0);
		const backupMs = Math.max(ckptAt, replicaAt);
		return {
			...counts,
			unknownForwards,
			latestEpoch,
			lastBackupAt: backupMs > 0 ? new Date(backupMs).toISOString() : null,
		};
	}
	async retryDeadJobs(): Promise<{ requeued: number }> {
		this.requireLive();
		const now = Date.now();
		const requeued = this.store.tx(() => {
			// Never auto-retry ambiguous outbound sends/forwards; only safe background jobs.
			const rows = this.store.all<{ id: number }>(
				"UPDATE job SET state = 'pending', due_at = ?, attempts = 0, last_error = NULL, lease_until = NULL WHERE state = 'dead' AND kind NOT IN ('send', 'route-forward', 'vacation-reply') RETURNING id",
				now,
			);
			return rows.length;
		});
		if (requeued > 0) this.armAlarm();
		return { requeued };
	}
	async backupEpochs(): Promise<{
		currentEpoch: string | null;
		lastBackupAt: string | null;
		epochs: BackupEpochSummary[];
	}> {
		const sql = this.ctx.storage.sql;
		const currentEpoch =
			sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").toArray()[0]
				?.value ?? null;
		const ckptAt = Number(getState(sql, "last_checkpoint_at") ?? 0);
		const epochs = await listBackupEpochs(this.env.BLOBS);
		const lastBackupAt =
			ckptAt > 0 ? new Date(ckptAt).toISOString() : (epochs[0]?.lastBackupAt ?? null);
		return { currentEpoch, lastBackupAt, epochs };
	}
	/** The browser sees the count and a short-lived approval for this exact batch, never its IDs. */
	async mailboxRepair(
		operator: string,
		version: number,
		kind: "receipts" | "copies",
		approval?: { token: string; expires: number },
	) {
		this.requireLive();
		if (!household(this.base) || !this.base.INSTALL_KEY || !["receipts", "copies"].includes(kind))
			return null;
		const select = () =>
			kind === "receipts"
				? this.store.all<{ id: string; revision: number }>(
						"SELECT id, updated_at AS revision FROM receipt WHERE status='failed' AND forward_to IS NULL AND forward_state IS NULL ORDER BY received_at, id LIMIT 10",
					)
				: this.sentCopyProblems({ limit: 10 }).map((p) => ({
						id: p.submissionId,
						revision: p.jobId,
					}));
		const batch = select();
		if (!batch.length) return null;
		const expires = approval?.expires ?? Date.now() + 5 * 60_000;
		const identity = JSON.stringify([
			"repair",
			this.ctx.id.toString(),
			operator,
			version,
			kind,
			expires,
			batch,
		]);
		const token = await keyFor(this.base.INSTALL_KEY, identity);
		const plan = { token, expires, count: batch.length };
		if (!approval) return plan;
		if (
			expires <= Date.now() ||
			token !== approval.token ||
			JSON.stringify(batch) !== JSON.stringify(select())
		)
			return null;
		// No await between comparing the snapshot and starting each guarded operation.
		const queued = await Promise.all(
			batch.map(({ id }) =>
				kind === "receipts" ? this.retryReceipt(id) : this.resolveSentCopy(id, "retry"),
			),
		);
		return { ...plan, count: queued.filter(Boolean).length };
	}
	async mailSettings() {
		this.requireLive(true);
		const keys = preferenceKeys;
		return {
			state: this.store.state("Setting"),
			items: keys.flatMap((key) =>
				findObjects(this.store, "Setting", "key", key).map((obj) => ({
					id: obj.id as string,
					key,
					valueJSON: JSON.stringify(obj.value),
				})),
			),
			splits: activeSplits(this.store),
		};
	}
	async googleMember(action: GoogleAction) {
		this.requireLive();
		if (this.shared) throw new Error("Choose a personal mailbox");
		const result = await googleAction(
			this.store.guarded(() => this.requireLive()),
			this.env,
			action,
		);
		this.googleTokenCaches.clear();
		this.armAlarm();
		this.broadcast();
		return result;
	}
	private aiEnabled() {
		return hostedProcessingAvailable(this.env) && hostedProcessingAllowed(this.store);
	}

	readonly schemaVersion: number;
	private storeCache: Store | undefined;
	/** ownerTokenHash(JMAP_TOKEN): owner sockets opened with another token are closed. */
	private ownerHash: string | null = null;
	/** In-memory cache of the short-lived Google OAuth access token for calendar sync. */
	private googleTokenCache: { current: GoogleAccessTokenCache | null } = {
		current: null,
	};
	/** The same for connected accounts, by `cal_account.id`. */
	private googleTokenCaches = new Map<string, { current: GoogleAccessTokenCache | null }>();
	/** Short-lived single-use tickets allowing browser WebSockets to authenticate without headers. */
	private wsTickets = new Map<string, { actor: Actor; session: Session; expiresAt: number }>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.base = env;
		// SQLite calls are synchronous, so migrating in the constructor completes before the
		// object handles its first request.
		this.schemaVersion = migrate(ctx.storage);
		// A new JMAP_TOKEN deploys a new version, which restarts the object: close owner sockets
		// opened with the old one. Every socket is checked, so one whose token expired or whose
		// grant was revoked while the object slept closes too.
		ctx.blockConcurrencyWhile(async () => {
			if (household(env)) {
				const id = ctx.storage.kv.get<string>("account");
				if (!id) return;
				if (!(await this.refreshMailbox(id))) return;
			}
			this.ownerHash = await ownerTokenHash(this.env.JMAP_TOKEN);
			for (const ws of ctx.getWebSockets()) this.checkSocket(ws);
			this.resumeJobs();
		});
	}

	/**
	 * After a restart: a migration may have asked for a job (`reindex_pending`) or left jobs pending
	 * with no alarm, so the alarm is armed now instead of at the next watchdog run. An object that
	 * was never used has no jobs and stays untouched (restore() needs it empty).
	 */
	private resumeJobs(): void {
		const mode = this.mode();
		if (mode === "replica" || mode === "fenced") return;
		const sql = this.ctx.storage.sql;
		const flagged =
			!mode &&
			(getState(sql, "reindex_pending") === "1" ||
				getState(sql, "filename_index_pending") === "1" ||
				getState(sql, "dav_bounds_pending") === "1");
		const pending = sql.exec("SELECT 1 FROM job WHERE state = 'pending' LIMIT 1").toArray().length;
		if (flagged || pending) this.armAlarm();
	}

	private get store(): Store {
		if (!this.storeCache) {
			if (household(this.base) && !this.env.ALLOWED_ACCOUNT)
				throw new Error("Missing mailbox context");
			this.storeCache = new Store(this.ctx.storage, this.env.ACCOUNT_ID);
			this.storeCache.policy.shared = this.shared;
			this.storeCache.policy.requireGoogleAccount = household(this.base);
			this.storeCache.policy.senders = household(this.base)
				? () => this.env.ALLOWED_SENDERS.split(",")
				: null;
			// A replica, quarantined restore or fenced object only reads: no bootstrap writes.
			if (!this.mode()) this.bootstrap();
		}
		return this.storeCache;
	}

	/** Default mailboxes, identities and the epoch. Idempotent; runs when an object is live. */
	private bootstrap(): void {
		const store = this.store;
		let armed = false;
		const sql = this.ctx.storage.sql;
		store.tx(() => {
			store.epoch();
			ensureDefaultMailboxes(store);
			ensureIdentities(store, this.allowedSenders());
			// Asked for by migration 22: through the journal, so every copy numbers the job alike.
			if (getState(sql, "reindex_pending") === "1") {
				store.enqueueJob("reindex", Date.now(), { after: 0 });
				setState(sql, "reindex_pending", null);
			}
			if (getState(sql, "filename_index_pending") === "1") {
				store.enqueueJob("index-filenames", Date.now(), { after: 0 });
				setState(sql, "filename_index_pending", null);
				armed = true;
			}
			// Correspondents of sends accepted before migration 26 (or before the restore point of
			// a legacy backup), through the journal, once.
			if (store.meta("correspondents_backfilled") !== "1") {
				store.run(BACKFILL_CORRESPONDENTS);
				store.setMeta("correspondents_backfilled", "1");
			}
			// CardDAV contact emails (migration 34) and imported Sent recipients, once.
			if (store.meta("contact_emails_backfilled") !== "1") {
				for (const row of store.all<{ id: string; data: string }>(
					`SELECT o.id, o.data FROM dav_object o
					 JOIN dav_collection c ON c.id = o.collection_id
					 WHERE c.kind = 'addressbook'`,
				)) {
					for (const addr of extractVCardEmails(row.data)) {
						store.run(
							"INSERT OR IGNORE INTO contact_email (dav_object_id, address) VALUES (?, ?)",
							row.id,
							addr,
						);
					}
				}
				store.setMeta("contact_emails_backfilled", "1");
			}
			// Who made older receipt-less emails (migration 37), from the change log's create actor,
			// once. Before the correspondent rebuild, which tells owner imports from agent ones.
			if (store.meta(IMPORTED_BY_BACKFILLED_META) !== "1") {
				backfillImportedBy(store);
				store.setMeta(IMPORTED_BY_BACKFILLED_META, "1");
			}
			// Correspondents rebuilt from what justifies them, once, through the journal.
			if (store.meta("sent_correspondents_backfilled") !== "2") {
				rebuildCorrespondents(store, this.allowedSenders());
				store.setMeta("sent_correspondents_backfilled", "2");
			}
			// Asked for by migration 27, or BOUNDS_VERSION moved past the one the bounds were last
			// rebuilt for (meta `dav_bounds_v`): every calendar row is looked at again from the
			// start, and a pending job's cursor (from an older version, or restored) is dropped.
			const boundsV = String(BOUNDS_VERSION);
			if (getState(sql, "dav_bounds_pending") === "1" || store.meta("dav_bounds_v") !== boundsV) {
				store.run("DELETE FROM job WHERE kind = 'davbounds' AND state = 'pending'");
				if (store.one(STALE_BOUNDS, BOUNDS_VERSION)) {
					store.enqueueJob("davbounds", Date.now(), {
						after: "",
						v: BOUNDS_VERSION,
					});
					armed = true;
				}
				store.setMeta("dav_bounds_v", boundsV);
				setState(sql, "dav_bounds_pending", null);
			}
			// Events stored before alerts existed (migration 40), or before EVENT_ALERTS_VERSION
			// moved (e.g. DEFAULT_ALERT_MINUTES 10 -> 2), get rebuilt once.
			const alertsV = String(EVENT_ALERTS_VERSION);
			if (store.meta("event_alerts_v") !== alertsV) {
				store.run("DELETE FROM job WHERE kind = 'event-alert-rebuild' AND state = 'pending'");
				if (store.one("SELECT 1 AS x FROM dav_object WHERE component = 'VEVENT' LIMIT 1")) {
					store.enqueueJob("event-alert-rebuild", Date.now(), { after: "" });
					armed = true;
				}
				store.setMeta("event_alerts_v", alertsV);
			}
			armed = this.maybeEnqueueRetriage(store) || armed;
			if (!store.policy.shared && !store.meta("order_history_v1")) {
				const since = Date.now() - 30 * 86_400_000;
				const last = store.one<{ last: number | null }>(
					"SELECT MAX(rowid) AS last FROM email WHERE received_at>=?",
					since,
				)?.last;
				if (last) {
					store.enqueueJob("order-history", Date.now(), { since, last, after: 0 });
					armed = true;
				}
				store.setMeta("order_history_v1", "1");
			}
		});
		store.takeTouched();
		if (armed) this.armAlarm();
	}

	/** `replica`, `quarantine`, or null for a live object. */
	private mode(): string | null {
		return getState(this.ctx.storage.sql, "mode") ?? null;
	}

	/** Send-as addresses from the server config (src/account/config.ts). */
	private allowedSenders(): string[] {
		const addresses = sendAs(this.store, this.env.ALLOWED_SENDERS);
		return household(this.base)
			? addresses.filter((x) => this.env.ALLOWED_SENDERS.split(",").includes(x))
			: addresses;
	}

	private context(store: Store = this.store): SubmissionContext {
		return {
			store,
			bucket: this.env.BLOBS,
			domain: this.env.PRIMARY_DOMAIN,
			requireEncryptedPush: household(this.base),
			apnsBundleIds: bundleIds(store, String(this.env.APNS_BUNDLE_IDS ?? "")),
			allowedSenders: this.allowedSenders(),
			sendEnabled: String(this.env.SEND_ENABLED) === "true",
			scheduled: () => this.armAlarm(),
			trackingEnabled: !!this.env.TRACKING_HMAC_KEY,
			ai: courierAi(store, this.env.TRIAGE_AI),
			contextualAIEnabled: this.aiEnabled(),
			triageAiModel: this.env.TRIAGE_AI_MODEL,
		};
	}

	/** RPC used by tests and health checks. */
	async getSchemaVersion(): Promise<number> {
		return this.schemaVersion;
	}

	// -------------------------------------------------------------------------------------------
	// Inbound

	/**
	 * Live RPCs refuse a replica or a quarantined restore: neither may take mail, serve clients or
	 * write account data except through replay and restore.
	 */
	private requireLive(readOnly = false): void {
		const mode = this.mode();
		// A quarantined restore can be read, to verify it before activation, but not changed.
		if (mode && !(readOnly && mode === "quarantine"))
			throw new Error(
				mode === "fenced"
					? "object is fenced; live requests go to the restored object"
					: `object is a ${mode}; live requests go to the live object`,
			);
	}

	/** Step 3 of ingest: commits the ledger row. Mail counts as accepted when this returns. */
	async recordReceipt(r: ReceiptRecord): Promise<void> {
		// A fenced object hands new mail to the restore that replaces it, so nothing accepted
		// between activation and the routing deploy is stranded here.
		const to = this.handoffTarget();
		if (to) return to.acceptHandoff(r);
		this.requireLive();
		this.writeReceipt(r);
	}

	/** The object a fenced one hands receipt-ledger writes to, or null when not fenced. */
	private handoffTarget() {
		if (this.mode() !== "fenced") return null;
		const to = getState(this.ctx.storage.sql, "fenced_to");
		return to ? namedStub(this.env, to) : null;
	}

	/**
	 * Where a fenced object forwards a grant check, revocation or forward outcome. `path` names the
	 * objects the call was forwarded to so far. Returns null when this object answers itself: it
	 * isn't fenced, or it is rolling back (unfence()) and the call came through the object it was
	 * fenced to, which is fenced back to this one by now. Throws HandoffCycle when the objects are
	 * fenced to each other (a rollback interrupted between the two fences) or the chain is too long.
	 */
	private handoffHop(path: string[]) {
		const sql = this.ctx.storage.sql;
		if (this.mode() !== "fenced") return null;
		const name = getState(sql, "fenced_to");
		if (!name) return null;
		// The call starts here: a restored object knows its own name, so a chain that returns to it
		// is seen at once.
		const self = getState(sql, "self");
		const seen = path.length || !self ? path : [self];
		if (this.unfencing && seen.includes(name)) return null;
		if (seen.includes(name) || seen.length >= MAX_HANDOFF_HOPS) throw new HandoffCycle(seen, name);
		return { to: namedStub(this.env, name), path: [...seen, name] };
	}

	/** Answering a forwarded call itself during a rollback (handoffHop()). */
	private answersHandoff(path: string[]): boolean {
		return this.mode() === "fenced" && this.unfencing > 0 && path.length > 0;
	}

	/** unfence() calls waiting for the object this one was fenced to (handoffHop()). */
	private unfencing = 0;

	/** Live, or a finalized quarantine that a fenced predecessor hands receipts to. */
	private takesHandoff(): boolean {
		const mode = this.mode();
		return !mode || (mode === "quarantine" && getState(this.ctx.storage.sql, "finalized") === "1");
	}

	/**
	 * Rollback of a swap: makes a fenced object live again. `self` is this object's name. The
	 * object it handed over to is fenced first (back to this one), so two objects are never live.
	 * Returns the sends that object had in transport when it was fenced (fence()). Every send still
	 * queued here was handed over by fence(), so it is held when this object goes live.
	 */
	async unfence(self: string, quarantineOnly = false): Promise<FenceResult> {
		const sql = this.ctx.storage.sql;
		const generation = () => getState(sql, "handoff_gen") ?? "0";
		// A repeated rollback, or one that lost a race with another, returns the first one's result
		// while no fence or unfence came after it.
		const done = () => this.mode() !== "fenced" && getState(sql, "unfenced_gen") === generation();
		const result = (): FenceResult => {
			// An array: written by a release that recorded only the sends in transport.
			const r = JSON.parse(getState(sql, "unfence_sending") ?? "[]") as InTransport[] | FenceResult;
			return Array.isArray(r) ? { sending: r, handedOver: [] } : r;
		};
		if (this.mode() !== "fenced") {
			if (done()) return result();
			throw new Error("object is not fenced");
		}
		// Read before the await: a concurrent rollback clears them.
		const before = generation();
		const prior = getState(sql, "prior_mode") ?? null;
		const to = getState(sql, "fenced_to");
		// While the target fences itself back to this object, the two are fenced to each other: a
		// call the target forwards here is answered here (handoffHop()).
		this.unfencing++;
		let fenced: FenceResult;
		try {
			fenced = to
				? await namedStub(this.env, to).fence(self, undefined, undefined, quarantineOnly)
				: { sending: [], handedOver: [] };
			// Both writers are now fenced. Return committed deliveries from the
			// quarantine before resuming ingestion on the original writer.
			if (to && quarantineOnly) await this.returnDeliveries(to, self);
		} finally {
			this.unfencing--;
		}
		const { sending, handedOver = [] } = fenced;
		const store = this.store;
		const won = store.tx(() => {
			if (this.mode() !== "fenced" || generation() !== before) return false;
			// Every send still queued here was handed to the target when this object was fenced, and
			// the target may have sent or canceled it since: held here too, so nothing goes out on
			// its own. The target is fenced now, so this object is the only one that can send it.
			// Set-based: one pass over the pending send jobs, then one over the outbox.
			const queued = store.all<{ id: string }>(
				"SELECT id FROM outbox WHERE state = 'queued' ORDER BY id",
			);
			if (queued.length) {
				store.run(
					`UPDATE job SET state = 'done' WHERE kind = 'send' AND state = 'pending'
					AND json_extract(payload, '$.submissionId') IN (SELECT id FROM outbox WHERE state = 'queued')`,
				);
				store.run("UPDATE outbox SET state = 'held' WHERE state = 'queued'");
				for (const { id } of queued) store.change("EmailSubmission", id, "u");
			}
			setState(sql, "mode", prior);
			setState(sql, "fenced_to", null);
			setState(sql, "prior_mode", null);
			setState(sql, "fence_attempts", null);
			this.nextHandoff();
			setState(sql, "unfenced_gen", generation());
			setState(
				sql,
				"unfence_sending",
				sending.length || handedOver.length ? JSON.stringify({ sending, handedOver }) : null,
			);
			return true;
		});
		if (!won) {
			if (done()) return result();
			throw new Error(
				"the object was fenced or unfenced again during the rollback; check and retry",
			);
		}
		if (!prior) {
			this.dropRevokedDevices();
			this.bootstrap();
		}
		this.armAlarm();
		return { sending, handedOver };
	}

	/**
	 * Receipts a fenced predecessor hands over. A finalized quarantine takes them too: its
	 * watchdog enqueues them once it is activated.
	 */
	async acceptHandoff(r: ReceiptRecord): Promise<void> {
		if (!this.takesHandoff())
			throw new Error(`object is a ${this.mode()}; it can't take handed-off mail`);
		if (r.accountId !== this.env.ACCOUNT_ID) throw new Error("receipt for another account");
		this.writeReceipt(r);
	}

	/**
	 * The newest idempotency ledger row here (Unix ms, 0 when empty): a fencing predecessor hands
	 * over the rows from about then on (fence()).
	 */
	async handoffWatermark(): Promise<number> {
		if (!this.takesHandoff() && this.mode() !== "fenced")
			throw new Error(`object is a ${this.mode()}; it can't take handed-off state`);
		return (
			this.store.one<{ t: number | null }>("SELECT MAX(created_at) AS t FROM idempotency")?.t ?? 0
		);
	}

	/**
	 * Grant revocations, idempotency ledger rows and unsent submissions a fencing predecessor hands
	 * over, so a grant it revoked stays revoked here, a retried submission it accepted is a repeat
	 * here, and a send it acknowledged is held here, even when none reached the journal this object
	 * was restored from. A submission this object already has keeps its own row. A fenced object
	 * takes them too: rollback fences the restored object back to it (unfence()).
	 */
	async acceptHandoffState(state: HandoffState): Promise<void> {
		if (!this.takesHandoff() && this.mode() !== "fenced")
			throw new Error(`object is a ${this.mode()}; it can't take handed-off state`);
		const store = this.store;
		let devices = 0;
		store.tx(() => {
			for (const r of state.revoked) {
				store.run(
					"INSERT OR IGNORE INTO revoked_grant (grant_id, revoked_at) VALUES (?, ?)",
					r.grantId,
					r.revokedAt,
				);
				// Restored registrations of a grant revoked there go now (activate() checks again).
				if (this.mode() !== "fenced") devices += destroyGrantDevices(store, r.grantId);
			}
			for (const r of state.idempotency)
				store.run(
					"INSERT OR IGNORE INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES (?, ?, ?, ?, ?)",
					r.key,
					r.submissionId,
					r.threadId,
					r.sendAt,
					r.createdAt,
				);
			for (const s of state.submissions ?? []) {
				if (store.one("SELECT 1 AS x FROM outbox WHERE id = ?", s.id)) continue;
				// Held, like every intention to send a restore finds: nothing is released on its own.
				store.run(
					`INSERT OR IGNORE INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state,
						created_at, error, idempotency_key, track, tracking_token)
					VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, ?)`,
					s.id,
					s.emailId,
					s.identityId,
					s.blobId,
					s.envelope,
					s.threadId,
					s.sendAt,
					s.createdAt,
					s.error,
					s.idempotencyKey,
					s.track,
					s.trackingToken,
				);
				// Its key or tracking token names another submission here: that one stands.
				if (!store.one("SELECT 1 AS x FROM outbox WHERE id = ?", s.id)) {
					console.warn("handed-over submission conflicts with one here; not held", s.id);
					continue;
				}
				for (const r of s.recipients)
					store.run(
						"INSERT OR IGNORE INTO recipient_status (submission_id, rcpt, state, smtp_reply, updated_at) VALUES (?, ?, ?, ?, ?)",
						s.id,
						r.rcpt,
						r.state,
						r.smtpReply,
						r.updatedAt,
					);
				store.change("EmailSubmission", s.id, "c");
			}
		});
		if (devices) this.broadcast();
	}

	/**
	 * Step 6 of a restore, on the object being replaced: stops every write, job, alarm, socket and
	 * backup here and routes new receipts to `target`. Idempotent for the same target. A
	 * quarantined restore can be fenced too (rollback before its activation finished); unfencing
	 * it returns it to quarantine.
	 *
	 * First, new JMAP requests that may write are refused (HTTP 503) and admitted ones are given
	 * `drainMs` to finish, so a request runs wholly here or wholly on the target; if any is still
	 * running then, nothing is fenced and this throws. Then revocations and idempotency keys are
	 * handed to the target, and it waits up to `waitMs` for sends in transport. It returns every
	 * send that was in transport when the fence began, with its outcome here so far.
	 */
	async fence(
		target: string,
		waitMs = FENCE_SEND_WAIT_MS,
		drainMs = FENCE_DRAIN_MS,
		quarantineOnly = false,
	): Promise<FenceResult> {
		const sql = this.ctx.storage.sql;
		const again = () => this.mode() === "fenced" && getState(sql, "fenced_to") === target;
		if (quarantineOnly && again() && getState(sql, "prior_mode") !== "quarantine")
			throw new Error("The restore already went live");
		const check = () => {
			const mode = this.mode();
			if (quarantineOnly && mode !== "quarantine") throw new Error("The restore already went live");
			if (mode && mode !== "quarantine")
				throw new Error(`only the live object can be fenced, not a ${mode}`);
			return mode;
		};
		if (!again()) {
			check();
			// From the moment admission closes, every send that enters transport is reported, even
			// one that finishes while admitted requests drain.
			if (!this.fencing)
				this.captured = new Set([...this.sending.values()].map((s) => s.attemptId));
			this.fencing++;
			try {
				await this.drain(drainMs);
				// Another fence may have finished while this one drained.
				if (!again()) {
					const mode = check();
					this.ctx.storage.transactionSync(() => {
						setState(sql, "mode", "fenced");
						setState(sql, "fenced_to", target);
						setState(sql, "prior_mode", mode);
						setState(sql, "next_ship", null);
						// The attempts in transport since admission closed: their outcomes are reported,
						// whenever they end. By attempt id, so one the 120 s lease already made `unknown`
						// while it still runs is reported too.
						const ids = new Set([
							...(this.captured ?? []),
							...[...this.sending.values()].map((s) => s.attemptId),
						]);
						const attempts = ids.size
							? this.store
									.all<{ id: string; submission_id: string }>(
										`SELECT id, submission_id FROM send_attempt
										WHERE id IN (SELECT value FROM json_each(?)) ORDER BY started_at, id`,
										JSON.stringify([...ids]),
									)
									.map((a) => [a.submission_id, a.id])
							: [];
						setState(sql, "fence_attempts", attempts.length ? JSON.stringify(attempts) : null);
						this.nextHandoff();
					});
					// Sockets close before the await, so none is served by a fenced object in between.
					for (const ws of this.ctx.getWebSockets()) {
						try {
							ws.close(WS_CLOSE_FENCED, "account moved; reconnect");
						} catch {
							// Already closing.
						}
					}
					await this.ctx.storage.deleteAlarm();
				}
			} finally {
				this.fencing--;
				if (!this.fencing) this.captured = null;
			}
		}
		// Repeated on a repeated fence, so a failed handoff is completed by retrying.
		const handedOver = await this.handOver(target);
		await this.settleSends(waitMs);
		return { sending: this.fencedSends(), handedOver };
	}

	/** Mutating JMAP requests admitted and not finished (runJmap()). */
	private readonly admitted = new Set<Promise<void>>();
	/** fence() calls draining admitted requests: new mutating requests are refused meanwhile. */
	private fencing = 0;
	/** Attempt ids of sends in transport since admission closed (fence()), while it is closed. */
	private captured: Set<string> | null = null;

	/** Waits up to `ms` for admitted mutating requests; throws if any is still running then. */
	private async drain(ms: number): Promise<void> {
		if (!this.admitted.size) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled([...this.admitted]),
			new Promise((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
		]);
		clearTimeout(timer);
		if (this.admitted.size)
			throw new Error("JMAP requests that may write are still running; nothing was fenced; retry");
	}

	/**
	 * Hands revocations, recent idempotency keys and unsent submissions to the object this one is
	 * fenced to. Returns the submissions handed over (the target holds them).
	 *
	 * Keys go in (created_at, key) order from a floor read once per handoff generation, and the
	 * floor and the last key handed over are kept in `handoff_progress`, so a retried fence goes on
	 * where a failed one stopped: the target's newest row moves as keys arrive, so a floor read again
	 * would skip older keys not yet sent. nextHandoff() starts it for each generation; a generation
	 * it didn't start (a fence by an older release) hands over the whole ledger. The floor is read before anything
	 * but revocations reaches the target, and keys go before submissions, whose keys the target's
	 * trigger records too.
	 */
	private async handOver(target: string): Promise<string[]> {
		const to = namedStub(this.env, target);
		const store = this.store;
		const sql = this.ctx.storage.sql;
		const generation = getState(sql, "handoff_gen") ?? "0";
		const current = () => (getState(sql, "handoff_gen") ?? "0") === generation;
		const revoked = store.all<{ grantId: string; revokedAt: number }>(
			"SELECT grant_id AS grantId, revoked_at AS revokedAt FROM revoked_grant",
		);
		await to.acceptHandoffState({ revoked, idempotency: [] });

		const progress = (): Progress | null => {
			const p = JSON.parse(getState(sql, "handoff_progress") ?? "null") as Partial<Progress> | null;
			return p?.gen === generation && p.v === HANDOFF_PROGRESS_V && p.since !== undefined
				? (p as Progress)
				: null;
		};
		let p = progress();
		if (!p) {
			const has = store.one("SELECT 1 AS x FROM idempotency LIMIT 1");
			// nextHandoff() marks a generation this release started. Without the mark, the fence ran
			// under a release that may have handed rows over before reading the floor, which moved
			// the target's newest row: the whole ledger goes instead.
			const raw = JSON.parse(
				getState(sql, "handoff_progress") ?? "null",
			) as Partial<Progress> | null;
			const ours = raw?.gen === generation && raw.v === HANDOFF_PROGRESS_V;
			// Otherwise the target was restored from the journal: rows from a margin before its
			// newest one on.
			const since = !has
				? null
				: ours
					? (await to.handoffWatermark()) - REDRIVE_MARGIN_MS
					: Number.MIN_SAFE_INTEGER;
			if (!current()) return [];
			// A concurrent fence that read the floor first wins: its batches are already on the target.
			p = progress() ?? {
				v: HANDOFF_PROGRESS_V,
				gen: generation,
				since,
				at: null,
			};
			setState(sql, "handoff_progress", JSON.stringify(p));
		}
		// Keys before submissions: a handed-over submission's key lands in the target's ledger
		// (trigger outbox_idempotency) and would move its newest row past keys not yet sent.
		if (p.since !== null) {
			for (;;) {
				const [t, k] = p.at ?? [p.since, ""];
				const idempotency = store.all<HandoffState["idempotency"][number]>(
					`SELECT key, submission_id AS submissionId, thread_id AS threadId, send_at AS sendAt,
						created_at AS createdAt FROM idempotency
					WHERE created_at >= ? AND (created_at > ? OR (created_at = ? AND key > ?))
					ORDER BY created_at, key LIMIT ?`,
					p.since,
					t,
					t,
					k,
					HANDOFF_BATCH,
				);
				if (!idempotency.length) break;
				await to.acceptHandoffState({ revoked: [], idempotency });
				// An unfence (or a new fence) since: a later handoff starts over.
				if (!current()) return [];
				const last = idempotency.at(-1) as HandoffState["idempotency"][number];
				p = { ...p, at: [last.createdAt, last.key] };
				setState(sql, "handoff_progress", JSON.stringify(p));
				if (idempotency.length < HANDOFF_BATCH) break;
			}
		}

		// Every submission that may still be sent, as it is here: the target may not have it (it
		// was made after the journal the target was restored from), and must not send it.
		const handedOver: string[] = [];
		let afterId = "";
		for (;;) {
			const rows = store.all<OutboxRow>(
				`SELECT * FROM outbox WHERE state IN ('queued', 'held', 'sending', 'unknown') AND hidden = 0
				AND id > ? ORDER BY id LIMIT ?`,
				afterId,
				HANDOFF_SUBMISSION_BATCH,
			);
			if (!rows.length) break;
			const submissions = rows.map(
				(r): HandedSubmission => ({
					id: r.id,
					emailId: r.email_id,
					identityId: r.identity_id,
					blobId: r.blob_id,
					envelope: r.envelope,
					threadId: r.thread_id,
					sendAt: r.send_at,
					createdAt: r.created_at,
					idempotencyKey: r.idempotency_key,
					track: r.track,
					trackingToken: r.tracking_token,
					error: r.error,
					recipients: store.all<HandedSubmission["recipients"][number]>(
						`SELECT rcpt, state, smtp_reply AS smtpReply, updated_at AS updatedAt
						FROM recipient_status WHERE submission_id = ?`,
						r.id,
					),
				}),
			);
			await to.acceptHandoffState({
				revoked: [],
				idempotency: [],
				submissions,
			});
			handedOver.push(...rows.map((r) => r.id));
			if (rows.length < HANDOFF_SUBMISSION_BATCH) break;
			afterId = rows.at(-1)?.id as string;
		}

		return handedOver;
	}

	/** The sends fence() found in transport, with each attempt's result here (null: in transport). */
	private fencedSends(): InTransport[] {
		const attempts = JSON.parse(getState(this.ctx.storage.sql, "fence_attempts") ?? "[]") as [
			string,
			string,
		][];
		return attempts.map(([submissionId, attemptId]) => ({
			submissionId,
			attemptId,
			result:
				this.store.one<{ result: string | null }>(
					"SELECT result FROM send_attempt WHERE id = ?",
					attemptId,
				)?.result ?? null,
		}));
	}

	/** Sends in transport (runJob "send"), by submission id, so fence() can wait for them. */
	private readonly sending = new Map<string, { run: Promise<unknown>; attemptId: string }>();

	/** Waits up to `waitMs` for sends already in transport. */
	private async settleSends(waitMs: number): Promise<void> {
		if (!this.sending.size) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled([...this.sending.values()].map((s) => s.run)),
			new Promise((resolve) => {
				timer = setTimeout(resolve, waitMs);
			}),
		]);
		clearTimeout(timer);
	}

	/**
	 * Every fence and unfence starts a new handoff generation, and drops outstanding WebAuthn
	 * challenges (a ceremony started before must start again). An activation that began in an
	 * earlier generation can't finish (activate()).
	 */
	private nextHandoff(): void {
		const sql = this.ctx.storage.sql;
		const gen = String(Number(getState(sql, "handoff_gen") ?? 0) + 1);
		setState(sql, "handoff_gen", gen);
		// The floor is read by the first handOver() of the generation.
		setState(sql, "handoff_progress", JSON.stringify({ v: HANDOFF_PROGRESS_V, gen }));
		sql.exec("DELETE FROM webauthn_challenge");
	}

	private writeReceipt(r: ReceiptRecord): void {
		const store = this.store;
		store.tx(() => this.insertReceipt(store, r));
	}

	private insertReceipt(store: Store, r: ReceiptRecord): void {
		store.run(
			`INSERT OR IGNORE INTO receipt (id, received_at, mail_from, rcpt_to, source, size, sha256, auth_results,
				status, forward_to, forward_state, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?)`,
			r.receiptId,
			r.receivedAt,
			r.mailFrom,
			r.rcptTo,
			r.source,
			r.size,
			r.sha256,
			r.authResults,
			r.forwardTo,
			r.forwardTo ? "pending" : null,
			Date.now(),
		);
		// An outcome that arrived first (a handoff target before re-drive) applies now.
		const early = store.meta(earlyForwardKey(r.receiptId));
		if (early) {
			this.applyForward(store, r.receiptId, early);
			store.run("DELETE FROM meta WHERE key = ?", earlyForwardKey(r.receiptId));
		}
	}

	private applyForward(store: Store, receiptId: string, state: string): void {
		store.run(
			"UPDATE receipt SET forward_state = ?, updated_at = ? WHERE id = ? AND forward_state IN ('pending', 'unknown')",
			state,
			Date.now(),
			receiptId,
		);
	}

	/** Step 4: the shadow forward's outcome. */
	async recordForward(
		receiptId: string,
		state: "accepted" | "failed",
		/** Objects the outcome was forwarded to so far (handoffHop()). */
		path: string[] = [],
	): Promise<void> {
		const hop = this.handoffHop(path);
		if (hop) return await hop.to.recordForward(receiptId, state, hop.path);
		if (!this.takesHandoff() && !this.answersHandoff(path)) this.requireLive();
		const store = this.store;
		store.tx(() => {
			// A handoff target may get the outcome of a receipt its predecessor accepted before the
			// re-drive brings the receipt here: kept until the receipt is written.
			if (!store.one("SELECT 1 AS x FROM receipt WHERE id = ?", receiptId))
				store.setMeta(earlyForwardKey(receiptId), state);
			else this.applyForward(store, receiptId, state);
		});
	}

	/** Called by the queue consumer with the parsed message. Idempotent on receiptId. */
	async ingest(
		receiptId: string,
		parsed: ParsedEmail,
		/** contentHash() of the raw message, for duplicate grouping. */
		hash?: string,
		/** Decoded HTML anchors. The account scores them alongside plain text. */
		links: LoginAnchor[] = [],
	): Promise<{ emailId: string | null; status: string }> {
		this.requireLive();
		return this.ingestParsed(receiptId, parsed, hash, links);
	}

	private ingestParsed(
		receiptId: string,
		parsed: ParsedEmail,
		hash?: string,
		links: LoginAnchor[] = [],
	): { emailId: string | null; status: string } {
		const store = this.store;
		const result = store.tx(() => {
			const receipt = store.one<{
				status: string;
				email_id: string | null;
				received_at: number;
				mail_from: string;
				rcpt_to: string;
				error: string | null;
			}>(
				"SELECT status, email_id, received_at, mail_from, rcpt_to, error FROM receipt WHERE id = ?",
				receiptId,
			);
			if (!receipt) throw new Error(`unknown receipt ${receiptId}`);
			// Only an explicit retry clears a restore hold. A delayed queue message cannot.
			if (
				receipt.status === "stored" ||
				receipt.status === "rejected" ||
				(receipt.status === "failed" && receipt.error === DELETED_RETRY_HOLD)
			) {
				return { emailId: receipt.email_id, status: receipt.status };
			}
			// A tombstone naming this receipt means the user deleted it: never re-deliver.
			if (store.one("SELECT 1 AS x FROM tombstone WHERE receipt_id = ?", receiptId)) {
				store.run(
					"UPDATE receipt SET status = 'stored', updated_at = ? WHERE id = ?",
					Date.now(),
					receiptId,
				);
				return { emailId: null, status: "stored" };
			}
			const verdict = ingestVerdict(store, parsed);
			const own = this.allowedSenders();
			const bounce = verdict.junk
				? { matched: false, submissionIds: [], recipients: [], detail: "" }
				: applyInboundBounce(store, parsed, receipt.mail_from, receipt.received_at);
			const rawTriage = verdict.junk
				? null
				: runTriage(
						store,
						parsed,
						own,
						links,
						receipt.rcpt_to ? [receipt.rcpt_to] : [],
						this.env.PRIMARY_DOMAIN,
					);
			const triage =
				rawTriage && bounce.matched
					? {
							...rawTriage,
							importance: "high" as const,
							category: "transactional" as const,
							reason: "delivery bounce",
							needsContextual: false,
						}
					: rawTriage;
			const messageId = parsed.messageId?.[0] ?? "";
			const dupKey = hash
				? JSON.stringify([
						receipt.mail_from.toLowerCase(),
						receipt.rcpt_to.toLowerCase(),
						hash,
						messageId,
					])
				: null;
			const head = dupKey
				? store.one<{ id: string; duplicate_of: string | null }>(
						"SELECT id, duplicate_of FROM email WHERE dup_key = ? AND received_at >= ? ORDER BY received_at LIMIT 1",
						dupKey,
						receipt.received_at - duplicateWindowMs(!!messageId),
					)
				: undefined;
			const candidateRule =
				!verdict.junk && !head && triage
					? matchRoutingRule(
							routingRules(store),
							parsed,
							triage,
							receipt.rcpt_to,
							own,
							activeSplits(store),
						)
					: null;
			// A tentative List-Id/heuristic label must not trigger disposal before contextual
			// classification. Address-only rules and pinned categories are already final.
			const pendingNewsletter =
				candidateRule?.categories?.includes("newsletter") &&
				triage?.category === "newsletter" &&
				triage.needsContextual &&
				!triage.rollupOnly &&
				this.aiEnabled();
			const matchedRule = pendingNewsletter ? null : candidateRule;
			const initialRole = verdict.junk
				? "junk"
				: matchedRule && !matchedRule.forwardTo && matchedRule.dispose !== "keep"
					? matchedRule.dispose
					: "inbox";
			const mailbox = mailboxByRole(store, initialRole) ?? mailboxByRole(store, "inbox");
			const emailId = insertEmail(store, {
				blobId: receiptBlobId(receiptId),
				receiptId,
				parsed,
				receivedAt: receipt.received_at,
				mailboxIds: mailbox ? [mailbox] : [],
				keywords: verdict.junk ? ["$junk"] : triage?.importance === "high" ? [IMPORTANT] : [],
			});
			if (verdict.junk)
				store.run("UPDATE email SET junk_reason = ? WHERE id = ?", verdict.reason, emailId);
			if (dupKey)
				store.run(
					"UPDATE email SET dup_key = ?, duplicate_of = ? WHERE id = ?",
					dupKey,
					head ? (head.duplicate_of ?? head.id) : null,
					emailId,
				);
			const thread = store.one<{ t: string }>(
				"SELECT thread_id AS t FROM email WHERE id = ?",
				emailId,
			);
			// A duplicate gets its own result but never opens a ReplyOwed.
			if (thread && triage) recordTriage(store, emailId, thread.t, triage, !head, own);
			if (thread && !verdict.junk && !head) {
				onNewMessage(store, thread.t);
				if (!bounce.matched && String(this.env.SEND_ENABLED) === "true") {
					maybeEnqueueVacationReply(store, parsed, receipt, own, Date.now());
				}
				const autoDisposing = matchedRule && matchedRule.dispose !== "keep";
				if (matchedRule?.forwardTo) {
					store.enqueueJob("route-forward", Date.now(), {
						emailId,
						ruleId: matchedRule.id,
						ruleName: matchedRule.name,
						forwardTo: matchedRule.forwardTo,
						dispose: matchedRule.dispose,
						tries: 0,
					});
				}
				const authCard = triage?.cards.find((c) => c.kind === "authentication");
				const calendar = triage?.cards.some((c) => c.kind === "calendar") ?? false;
				const hasSureCode = authCard?.actions.includes("copyCode") ?? false;
				const hasSureLink = authCard?.actions.includes("openLink") ?? false;
				const kind = autoDisposing
					? null
					: (alertReason(store, parsed, {
							important: triage?.importance === "high",
							loginCode: hasSureCode,
							loginLink: hasSureLink,
						}) ??
						((this.shared || wantsEveryAlert(store)) &&
						override(store, senderOf(parsed)) !== "quiet"
							? "other"
							: null));
				const contextualEnabled =
					!autoDisposing &&
					this.aiEnabled() &&
					!!triage &&
					triage.needsContextual === true &&
					triage.category !== "code" &&
					!triage.sensitive;
				if (triage && !triage.sensitive) {
					noteDelivery(store, emailId, thread.t, triage, contextualEnabled);
					if (initialRole === "trash" || initialRole === "archive")
						store.run("UPDATE triage_review SET disposed=1 WHERE email_id=?", emailId);
				}
				const immediateAlert =
					triage?.rollupOnly || triage?.importance === "high" || hasSureCode || hasSureLink;
				// Mail with a calendar part alerts after iMIP has looked at it: an applied invitation
				// alerts as one (docs/extensions/calendar.md "Event alerts").
				if (calendar)
					store.enqueueJob("imip", Date.now(), {
						emailId,
						kind,
						quiet: autoDisposing || override(store, senderOf(parsed)) === "quiet",
					});
				else if (kind && (!contextualEnabled || immediateAlert))
					store.enqueueJob("alert", Date.now(), { emailId, kind });
				// Decision #3: expire Sure login codes / sign-in / verify links after 1 hour
				// (never auto-mark-read password-reset emails).
				if (authCard && authCard.purpose !== "reset" && triage?.category === "code") {
					store.enqueueJob("login-expire", Date.now() + LOGIN_EXPIRE_MS, {
						emailId,
						markRead: true,
					});
				}
				if (contextualEnabled) {
					store.enqueueJob("triage-classify", Date.now(), {
						emailId,
						rollupOnly: !!triage?.rollupOnly,
						deferAlert: !calendar && !immediateAlert,
						fallbackKind: !calendar && !immediateAlert ? kind : null,
					} satisfies TriageClassifyPayload);
				}
			}
			store.run(
				"UPDATE receipt SET status = 'stored', email_id = ?, error = NULL, updated_at = ? WHERE id = ?",
				emailId,
				Date.now(),
				receiptId,
			);
			return { emailId, status: "stored" };
		});
		this.broadcast();
		this.armAlarm();
		return result;
	}

	/** Records a permanent ingest failure (unparseable message). An admin can re-drive it. */
	async failReceipt(receiptId: string, error: string): Promise<void> {
		this.requireLive();
		this.markFailed(receiptId, error);
	}

	private markFailed(receiptId: string, error: string): void {
		// Never turns stored or rejected mail into a failure.
		this.store.run(
			"UPDATE receipt SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('received', 'processing')",
			error,
			Date.now(),
			receiptId,
		);
	}

	/** Feedback reports allowed per rolling hour (POST /feedback). */
	async allowFeedback(now = Date.now()): Promise<boolean> {
		this.requireLive();
		const store = this.store;
		const recent = (JSON.parse(store.meta("feedback_at") ?? "[]") as number[]).filter(
			(t) => now - t < 3_600_000,
		);
		if (recent.length >= FEEDBACK_PER_HOUR) return false;
		store.tx(() => store.setMeta("feedback_at", JSON.stringify([...recent, now])));
		return true;
	}

	/** One fetch of a tracking image (src/tracking.ts). Pushes only when trackingState changed. */
	async recordOpen(token: string, userAgent: string, asn: number | null): Promise<boolean> {
		this.requireLive();
		// Pending before this call (another writer's change, such as GC's tombstones) stays pending.
		const pending = this.store.touches("TrackingEvent");
		const changed = recordOpen(this.store, token, userAgent, asn, Date.now());
		// Events alone push nothing; other requests' pending changes stay pending. A state change
		// pushes both types.
		if (!changed && !pending) this.store.untouch("TrackingEvent");
		if (changed) this.broadcast();
		return changed;
	}

	/** One blob GC pass (src/account/gc.ts). `now` is for tests. */
	async gc(now = Date.now(), continuation?: GcContinuation): Promise<GcResult> {
		this.requireLive();
		return runGc(
			{
				store: this.store,
				bucket: this.env.BLOBS,
				epoch: this.store.epoch(),
				hmacKey: this.env.BACKUP_HMAC_KEY,
				retention: {
					sql: this.ctx.storage.sql,
					schemaVersion: this.schemaVersion,
					accountId: this.env.ACCOUNT_ID,
					getState: (k) => getState(this.ctx.storage.sql, k),
					setState: (k, v) => setState(this.ctx.storage.sql, k, v),
					transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
				},
			},
			now,
			continuation,
		);
	}

	/**
	 * Records an upload. Callers register before writing the bytes, so GC either sees the row or
	 * finishes its delete first (src/account/gc.ts).
	 */
	/** The first submission any of `keys` names in the idempotency ledger (MCP send_email). */
	async submissionForKeys(
		keys: string[],
	): Promise<{ key: string; submissionId: string; sendAt: number } | null> {
		this.requireLive(true);
		for (const key of keys) {
			const row = this.store.one<{ submission_id: string; send_at: number }>(
				"SELECT submission_id, send_at FROM idempotency WHERE key = ?",
				key,
			);
			if (row) return { key, submissionId: row.submission_id, sendAt: row.send_at };
		}
		return null;
	}

	async registerUpload(blobId: string, type: string, size: number, person?: string): Promise<void> {
		this.requireLive();
		const key = blobKey(blobId);
		if (!key) throw new Error(`bad blob id ${blobId}`);
		await awaitDelete(key);
		// Fenced while the delete was awaited: refuse instead of acknowledging here.
		this.requireLive();
		if (this.shared) {
			if (!person) throw new Error("A shared upload needs a member");
			this.ctx.storage.kv.put(`upload:${person}:${blobId}`, Date.now());
		}
		// A repeated upload restarts the upload's lifetime (src/account/gc.ts).
		this.store.run(
			`INSERT INTO upload (blob_id, type, size, created_at) VALUES (?, ?, ?, ?)
			ON CONFLICT (blob_id) DO UPDATE SET created_at = excluded.created_at`,
			blobId,
			type,
			size,
			Date.now(),
		);
	}

	// -------------------------------------------------------------------------------------------
	// CalDAV and CardDAV (src/dav/handler.ts)

	/** A DAV request, as the owner, a signed-in device, or an agent (audited). */
	async dav(
		req: DavRequest,
		agent?: Extract<Actor, { kind: "agent" | "device" }>,
	): Promise<DavResponse> {
		if (this.grantRevoked(agent)) return { status: 401, headers: {}, body: "Unauthorized" };
		return this.withDav(agent, `DAV/${req.method}`, (h) => h.handle(req));
	}

	/**
	 * True for a device or agent whose grant was revoked here: its token can still
	 * unwrap while OAUTH_KV propagates the delete, so requests are refused here too.
	 */
	private grantRevoked(actor: Actor | undefined): boolean {
		if (actor?.kind !== "device" && actor?.kind !== "agent") return false;
		// A device or agent actor always carries its grant; one without is refused, not trusted.
		if (!actor.grantId) return true;
		return this.isRevoked(actor.grantId);
	}

	private isRevoked(grantId: string): boolean {
		return !!this.store.one("SELECT 1 AS x FROM revoked_grant WHERE grant_id = ?", grantId);
	}

	/**
	 * False once the account revoked `grantId`. The Worker asks before serving any route that
	 * takes an OAuth token and doesn't pass the actor to a method that checks it (src/auth.ts).
	 */
	async grantActive(
		grantId: string,
		/** Objects the check was forwarded to so far (handoffHop()). */
		path: string[] = [],
	): Promise<boolean> {
		// A fenced object's revocations are recorded on its successor (revokeGrant()). Its own,
		// handed over by fence(), count until the successor has them.
		if (this.isRevoked(grantId)) return false;
		let hop: ReturnType<AccountDO["handoffHop"]>;
		try {
			hop = this.handoffHop(path);
		} catch (e) {
			// Objects fenced to each other: no object can say the grant is live, so it isn't.
			if (e instanceof HandoffCycle) return false;
			throw e;
		}
		return hop ? await hop.to.grantActive(grantId, hop.path) : true;
	}

	/**
	 * Whether `blobId` is a blob this account names (an email, outbox row or upload, or for a part
	 * id the message it is a part of). Downloads ask before reading R2, so a blob id that outlived
	 * its last reference (kept for backups until GC) can't be read (src/jmap/routes.ts).
	 */
	async blobVisible(blobId: string): Promise<boolean> {
		this.requireLive(true);
		return knownBlob(this.store, this.env.BLOBS, blobId);
	}

	/**
	 * Authorizes a JMAP download and returns how the route should fetch it from R2 (streaming whole
	 * object, R2 byte-range read for a leaf MIME part, or full-part fallback).
	 */
	async blobDownloadSpec(blobId: string, person?: string): Promise<BlobDownloadSpec | null> {
		this.requireLive(true);
		if (
			!(await knownBlob(
				person ? this.store.as(`member:${person}`) : this.store,
				this.env.BLOBS,
				blobId,
			))
		)
			return null;
		const part = splitPartBlobId(blobId);
		const key = blobKey(part ? part.base : blobId);
		if (!key) return null;
		if (!part) return { kind: "whole", key };
		if (part.inner === undefined) {
			const row = this.store.one<{ parsed: string; size: number }>(
				"SELECT parsed, size FROM email WHERE blob_id = ? LIMIT 1",
				part.base,
			);
			if (row) {
				try {
					const parsed = JSON.parse(row.parsed) as ParsedEmail;
					const range = leafPartRange(parsed, row.size, part.partId);
					if (range) return { kind: "leaf-range", key, ...range };
				} catch {
					// Corrupt or partial JSON falls back to full-part decoding.
				}
			}
		}
		return { kind: "full-part", key };
	}

	/** Calendar objects with instances in `[from, to)` (Unix ms), expanded. For MCP. */
	async calendarEvents(
		from: number,
		to: number,
		agent: Extract<Actor, { kind: "agent" }>,
	): Promise<ReturnType<DavHandler["events"]>> {
		return this.withDav(agent, "DAV/events", (h) => h.events(from, to));
	}

	/** Busy blocks and gaps of at least `minMs` in `[from, to)`, across every calendar. For MCP. */
	async calendarFree(
		from: number,
		to: number,
		minMs: number,
		agent: Extract<Actor, { kind: "agent" }>,
	): Promise<{ busy: Block[]; free: Block[] }> {
		return this.withDav(agent, "DAV/free", (h) => {
			const busy = busyBlocks(withoutCopies(h.events(from, to)), h.addresses, from, to);
			return { busy, free: freeGaps(busy, from, to, minMs) };
		});
	}

	/** Stored events matching `query`. For MCP. */
	async calendarSearch(
		query: string,
		from: number | null,
		to: number | null,
		limit: number,
		agent: Extract<Actor, { kind: "agent" }>,
	): Promise<ReturnType<DavHandler["search"]>> {
		return this.withDav(agent, "DAV/search", (h) => h.search(query, from, to, limit));
	}

	/** Answers an invitation (ACCEPTED, DECLINED, TENTATIVE). For MCP. */
	async calendarRespond(
		uid: string,
		status: string,
		agent: Extract<Actor, { kind: "agent" }>,
	): Promise<DavResponse> {
		return this.withDav(agent, "DAV/respond", (h) => h.respond(uid, status));
	}

	private withDav<T>(
		agent: Extract<Actor, { kind: "agent" | "device" }> | undefined,
		what: string,
		fn: (h: DavHandler) => T,
	): T {
		this.requireLive(/^DAV\/(GET|HEAD|OPTIONS|PROPFIND|REPORT|free|search)$/.test(what));
		// dav() answers 401 first; the MCP calendar tools reach this directly.
		if (this.grantRevoked(agent)) throw new Error("grant revoked");
		const store = this.store.as(agent ? actorId(agent) : "owner");
		const handler = new DavHandler(
			store,
			this.env.ACCOUNT_ID,
			this.allowedSenders(),
			this.mode() !== null,
		);
		let error: string | null = null;
		try {
			const out = fn(handler);
			const status = (out as { status?: unknown })?.status;
			if (typeof status === "number" && status >= 400) error = `HTTP ${status}`;
			return out;
		} catch (e) {
			error = (e as Error).message;
			throw e;
		} finally {
			// Changes are attributed to the device or agent; only agents are audited.
			if (agent?.kind === "agent") recordAudit(this.store, agent, [what], store.written, error);
			this.broadcast();
			this.armAlarm();
		}
	}

	// -------------------------------------------------------------------------------------------
	// JMAP

	/**
	 * Runs a JMAP request for `actor`. Returns the HTTP status and the JSON response body. Every
	 * request by an agent writes an AuditEntry, whether it succeeded or not.
	 */
	async jmap(body: unknown, actor: Actor): Promise<{ status: number; body: string }> {
		const { status, body: out } = await this.runJmap(body, actor);
		return { status, body: JSON.stringify(out) };
	}

	/** Audits an agent call that doesn't run JMAP: a blob download, or a refused request. */
	async auditAction(
		actor: Extract<Actor, { kind: "agent" }>,
		what: string[],
		error: string | null = null,
	): Promise<void> {
		this.requireLive();
		recordAudit(this.store, actor, what, [], error);
		this.broadcast();
	}

	/**
	 * mark_spam's `block` (MCP): a manual rule for the single From address or domain of each email,
	 * in one transaction (src/jmap/spam.ts blockSenders). Audited like a JMAP request.
	 */
	async spamBlock(
		emailIds: string[],
		verdict: "junk" | "notjunk",
		by: "sender" | "domain",
		agent: Extract<Actor, { kind: "agent" }>,
	): Promise<BlockResult> {
		this.requireLive();
		if (this.grantRevoked(agent)) throw new Error("grant revoked");
		const store = this.store.as(actorId(agent));
		let error: string | null = null;
		try {
			const out = store.tx(() =>
				blockSenders(
					store,
					emailIds.slice(0, CORE_LIMITS.maxObjectsInSet),
					verdict,
					by,
					ownAddresses(store, this.allowedSenders()),
				),
			);
			if (out.errors.length) error = out.errors.map((e) => `${e.sender}: ${e.reason}`).join("; ");
			return out;
		} catch (e) {
			error = (e as Error).message;
			throw e;
		} finally {
			recordAudit(this.store, agent, ["SpamRule/block"], store.written, error);
			this.broadcast();
		}
	}

	private async runJmap(body: unknown, actor: Actor): Promise<{ status: number; body: Args }> {
		const methods = Array.isArray((body as Args | null)?.methodCalls)
			? ((body as Args).methodCalls as unknown[]).map((c) =>
					Array.isArray(c) ? String(c[0]) : "?",
				)
			: [];
		const readOnly = methods.every(
			(m) =>
				m === "Core/echo" ||
				m === "Triage/previewSplits" ||
				m === "Triage/review" ||
				m === "Triage/classifications" ||
				/\/(get|query|changes|queryChanges)$/.test(m),
		);
		// Routing still points here after a fence: the client retries once the deploy lands.
		if (this.mode() === "fenced")
			return {
				status: 503,
				body: {
					type: "about:blank",
					status: 503,
					detail: "account moved; retry",
				},
			};
		this.requireLive(readOnly);
		if (this.grantRevoked(actor))
			return {
				status: 401,
				body: { type: "about:blank", status: 401, detail: "grant revoked" },
			};
		if (readOnly) return this.runAdmitted(body, actor, methods);
		// A fence in progress refuses the request before any method runs; one admitted before it
		// runs to the end here, and the fence waits for it (fence()).
		if (this.fencing) {
			if (actor.kind === "agent")
				recordAudit(this.store, actor, methods, [], "account moving; request refused");
			return {
				status: 503,
				body: {
					type: "about:blank",
					status: 503,
					detail: "account moved; retry",
				},
			};
		}
		let finish = () => {};
		const running = new Promise<void>((resolve) => {
			finish = resolve;
		});
		this.admitted.add(running);
		try {
			return await this.runAdmitted(body, actor, methods);
		} finally {
			this.admitted.delete(running);
			finish();
		}
	}

	private async runAdmitted(
		body: unknown,
		actor: Actor,
		methods: string[],
	): Promise<{ status: number; body: Args }> {
		// A fence or unfence while the request awaits (R2, a blob) must not let a later write commit
		// and be acknowledged here: every write checks, in its own transaction, that the object is
		// still in the mode and handoff generation the request started in.
		const sql = this.ctx.storage.sql;
		const mode = this.mode();
		const generation = getState(sql, "handoff_gen") ?? "0";
		const handoff = { moved: false };
		const store = this.store.as(actorId(actor), actor.access).guarded(() => {
			if (this.mode() === mode && (getState(sql, "handoff_gen") ?? "0") === generation) return;
			handoff.moved = true;
			throw new Error("account moved during the request; retry");
		});
		const moved = {
			type: "about:blank",
			status: 503,
			detail: "account moved; retry",
		};
		let error: string | null = null;
		try {
			const req = validateRequest(body);
			// PushDevices record the grant that made them (docs/extensions/apns.md).
			const grantId = actor.kind === "owner" ? null : (actor.grantId ?? null);
			// Feed URLs are sealed here, before any method runs, because the hooks that store them
			// are synchronous. Plain text never reaches the database.
			const key = this.env.FEED_URL_KEY;
			const feedSeals = key ? new Map<string, string>() : undefined;
			if (key && feedSeals)
				for (const u of feedUrlsIn(body)) {
					const url = feedUrl(u, this.env.PRIMARY_DOMAIN);
					if (url) feedSeals.set(u, await sealUrl(key, url.toString()));
				}
			const res = await runRequest(
				{
					...this.context(store),
					grantId,
					...(actor.kind === "device" && actor.sharedPush ? { sharedPush: actor.sharedPush } : {}),
					...(feedSeals ? { feedSeals } : {}),
				},
				req,
			);
			// Writes before the move committed here, but the object that serves the account now
			// doesn't have them: the client retries the whole request there.
			if (handoff.moved) {
				error = "account moved during the request";
				return { status: 503, body: moved };
			}
			const failed = (res.methodResponses as Args[]).filter(
				(r) => Array.isArray(r) && r[0] === "error",
			);
			if (failed.length) error = failed.map((r) => (r as unknown as Args[])[1]?.type).join(",");
			// A /set, /import or /copy that refused objects (a send refused through notCreated) is a
			// failure too.
			const refused = (res.methodResponses as unknown[]).flatMap((r) => {
				if (!Array.isArray(r) || typeof r[0] !== "string" || !/\/(set|import|copy)$/.test(r[0]))
					return [];
				const body = r[1] as Args | null;
				return ["notCreated", "notUpdated", "notDestroyed"].flatMap((k) => {
					const errs = body?.[k] as Record<string, Args> | null | undefined;
					if (!errs || typeof errs !== "object") return [];
					return Object.entries(errs).map(([id, e]) => `${r[0]} ${k} ${id}: ${e?.type}`);
				});
			});
			if (refused.length) error = [error, ...refused.slice(0, 10)].filter(Boolean).join("; ");
			return { status: 200, body: res };
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			if (handoff.moved) return { status: 503, body: moved };
			if (e instanceof RequestError)
				return {
					status: e.status,
					body: { type: e.type, status: e.status, detail: e.detail },
				};
			throw e;
		} finally {
			// Only a live object writes: a read-only request also runs on a quarantined restore, and
			// one that awaited R2 may end after a fence. It wrote nothing, so the entry is dropped.
			if (actor.kind === "agent") {
				if (!this.mode()) recordAudit(this.store, actor, methods, store.written, error);
				else console.warn("agent request not audited: object is a", this.mode(), methods);
			}
			this.broadcast();
		}
	}

	/** Current state per type, for push (RFC 8620 section 7.1). */
	private states(types: DataType[] = PUSH_TYPES): Record<string, string> {
		return Object.fromEntries(types.map((t) => [t, this.store.state(t)]));
	}

	// -------------------------------------------------------------------------------------------
	// WebSocket (RFC 8887), hibernatable

	async issueWsTicket(actor: Actor, session: Session): Promise<string> {
		this.requireLive();
		if (!this.sessionValid(session, actor)) throw new Error("unauthorized");
		const now = Date.now();
		for (const [k, v] of this.wsTickets) {
			if (v.expiresAt <= now) this.wsTickets.delete(k);
		}
		if (this.wsTickets.size >= 64) {
			const oldest = this.wsTickets.keys().next().value;
			if (oldest) this.wsTickets.delete(oldest);
		}
		const bytes = crypto.getRandomValues(new Uint8Array(24));
		let bin = "";
		for (const b of bytes) bin += String.fromCharCode(b);
		const ticket = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		this.wsTickets.set(ticket, { actor, session, expiresAt: now + 30_000 });
		return ticket;
	}

	override async fetch(request: Request): Promise<Response> {
		if (this.mode()) return new Response("Not the live object", { status: 503 });
		// The JMAP route authenticated the caller and names it in these headers, OR the browser
		// presented a single-use ticket from POST /jmap/ws-ticket. Checked, with the grant's
		// revocation, before the Upgrade header and before the socket is accepted.
		let actor: Actor;
		let session: Session;
		const actorHeader = request.headers.get("x-actor");
		const sessionHeader = request.headers.get("x-session");
		if (actorHeader && sessionHeader) {
			actor = JSON.parse(actorHeader) as Actor;
			session = JSON.parse(sessionHeader) as Session;
		} else {
			const ticket = new URL(request.url).searchParams.get("ticket");
			const entry = ticket ? this.wsTickets.get(ticket) : undefined;
			if (ticket) this.wsTickets.delete(ticket);
			if (!entry || entry.expiresAt <= Date.now()) return unauthorized();
			actor = entry.actor;
			session = entry.session;
		}
		if (!this.sessionValid(session, actor)) return unauthorized();
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket", { status: 426 });
		}
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
		this.ctx.acceptWebSocket(server);
		const attachment: WsAttachment = {
			push: false,
			types: null,
			actor,
			session,
			openedAt: Date.now(),
		};
		server.serializeAttachment(attachment);
		// The subprotocol is echoed only when the client offered it (RFC 6455 section 4.2.2).
		const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
			.split(",")
			.map((p) => p.trim());
		return new Response(null, {
			status: 101,
			webSocket: client,
			headers: offered.includes("jmap") ? { "Sec-WebSocket-Protocol": "jmap" } : {},
		});
	}

	/**
	 * False once the token behind a socket has expired, its grant has been revoked, or (for the
	 * account token) JMAP_TOKEN no longer matches the token it was opened with. A socket without
	 * a recorded session or token hash (accepted before they were stored) must reconnect.
	 */
	private sessionValid(session: Session | undefined, actor: Actor | undefined): boolean {
		if (!actor || !session) return false;
		if (actor.kind === "owner") return !!session.tokenHash && session.tokenHash === this.ownerHash;
		// Anything else is a grant's token: it needs its grant and a real expiry. Written so a
		// missing, null or NaN value fails closed.
		const { grantId, expiresAt } = session;
		if (typeof grantId !== "string" || !grantId) return false;
		if (actor.kind !== "device" || actor.grantId !== grantId) return false;
		if (typeof expiresAt !== "number" || !(expiresAt > Date.now())) return false;
		return !this.isRevoked(grantId);
	}

	/** Closes the socket if its session is no longer valid. Returns whether it is still usable. */
	private checkSocket(ws: WebSocket): boolean {
		// A fenced, replica or quarantined object serves no socket.
		if (this.mode()) {
			try {
				ws.close(WS_CLOSE_FENCED, "account moved; reconnect");
			} catch {
				// Already closing.
			}
			return false;
		}
		const att = ws.deserializeAttachment() as WsAttachment | null;
		if (this.sessionValid(att?.session, att?.actor)) return true;
		try {
			ws.close(WS_CLOSE_AUTH, "token expired or revoked");
		} catch {
			// Already closing.
		}
		return false;
	}

	// A sole administrator may be recovering their own mailbox. Its original
	// passkeys can still confirm cancellation while all ordinary writes are fenced.
	async abortConfirmation(change: string, assertion?: AssertionInput) {
		if (!household(this.base)) throw new Error("Households disabled");
		const pending = await directory(this.base).transition();
		if (!pending || pending.id !== change || pending.action.op !== "activate" || pending.abortBy)
			throw new Error("No pending restore");
		const digest = await consentDigest(`cancel-restore:${change}`);
		if (
			this.mode() !== "fenced" ||
			pending.action.account !== this.env.ACCOUNT_ID ||
			getState(this.ctx.storage.sql, "fenced_to") !== pending.action.target
		)
			this.requireLive();
		if (!assertion)
			return {
				challenge: newChallenge(this.store, "agent-key", digest),
				ids: listPasskeys(this.store).map((p) => p.id),
				rpId: this.relyingParty().id,
			};
		try {
			await verifyPasskey(this.store, this.relyingParty(), assertion, digest, "agent-key");
			return { verified: true };
		} catch {
			return { verified: false };
		}
	}

	/** Passkeys (src/passkeys.ts): what the consent and admin pages call. */
	/** `consent` is the consent handle an `authorize` challenge is bound to. */
	async passkeyChallenge(
		purpose: ChallengePurpose,
		consent?: string,
	): Promise<{ challenge: string; ids: string[] }> {
		this.requireLive();
		const digest = consent ? await consentDigest(consent) : null;
		return {
			challenge: newChallenge(this.store, purpose, digest),
			ids: listPasskeys(this.store).map((p) => p.id),
		};
	}

	async passkeyRegister(input: RegistrationInput, approval?: AssertionInput): Promise<PasskeyInfo> {
		this.requireLive();
		if (approval) {
			await verifyPasskey(
				this.store,
				this.relyingParty(),
				approval,
				await consentDigest("add"),
				"passkey-change",
			);
			this.requireLive();
		}
		return registerPasskey(
			this.store.guarded(() => this.requireLive()),
			this.relyingParty(),
			input,
			approval?.id,
		);
	}

	/** The passkey's name, or why the check failed (a refusal is a result, not an RPC error). */
	async passkeyVerify(
		input: AssertionInput,
		consent: string,
		purpose: "authorize" | "agent-key" | "mail-settings" = "authorize",
	): Promise<{ name: string } | { error: string }> {
		this.requireLive();
		try {
			const digest = await consentDigest(consent);
			return {
				name: await verifyPasskey(this.store, this.relyingParty(), input, digest, purpose),
			};
		} catch (e) {
			// Anything else comes from malformed input (atob, WebCrypto).
			return {
				error: e instanceof PasskeyError ? e.message : "bad passkey response",
			};
		}
	}

	async passkeys(): Promise<PasskeyInfo[]> {
		this.requireLive(true);
		return listPasskeys(this.store);
	}

	async passkeyDelete(id: string, approval: AssertionInput): Promise<boolean> {
		this.requireLive();
		await verifyPasskey(
			this.store,
			this.relyingParty(),
			approval,
			await consentDigest(`delete:${id}`),
			"passkey-change",
		);
		this.requireLive();
		return deletePasskey(this.store, id);
	}

	private relyingParty(): RelyingParty {
		const origin = new URL(this.env.PUBLIC_ORIGIN).origin;
		return { id: new URL(origin).hostname, origin };
	}

	/**
	 * Called before a grant is revoked: refuses its sockets from now on and closes open ones, and
	 * destroys the PushDevices it created.
	 */
	async revokeGrant(
		grantId: string,
		/** Objects the revocation was forwarded to so far (handoffHop()). */
		path: string[] = [],
	): Promise<void> {
		// A fenced object's sockets are closed; the revocation belongs to its successor.
		const hop = this.handoffHop(path);
		if (hop) return await hop.to.revokeGrant(grantId, hop.path);
		if (!this.takesHandoff() && !this.answersHandoff(path)) this.requireLive();
		this.store.run(
			"INSERT OR IGNORE INTO revoked_grant (grant_id, revoked_at) VALUES (?, ?)",
			grantId,
			Date.now(),
		);
		for (const ws of this.ctx.getWebSockets()) this.checkSocket(ws);
		// A fenced object rolling back destroys the grant's devices when it goes live (unfence()).
		if (this.mode() !== "fenced" && destroyGrantDevices(this.store, grantId)) this.broadcast();
	}

	// Move provider IDs (never secrets) into local durable storage in the
	// same transaction as rotation or revocation. This also works while the
	// mailbox is suspended and its normal jobs are intentionally paused.
	private queueToken(token: RetiredToken) {
		this.ctx.storage.kv.put(`retired:${token.tokenId}`, token);
	}
	async retiredTokens() {
		this.requireLive();
		return Array.from(
			this.ctx.storage.kv.list<RetiredToken>({ prefix: "retired:" }),
			([, token]) => token,
		);
	}
	async confirmTokenDeletion(tokenId: string) {
		this.requireLive();
		this.ctx.storage.kv.delete(`retired:${tokenId}`);
	}

	/**
	 * Records the Cloudflare Access Service Token minted for an OAuth device client.
	 * Returns the previous `token_id` if this device already had one (so the caller can revoke it).
	 */
	async recordDeviceAccessToken(
		clientId: string,
		tokenId: string,
		accessClientId: string,
		deviceName: string,
	): Promise<{ tokenId: string; accessClientId: string } | null> {
		this.requireLive();
		return this.store.tx(() => {
			const prev = this.store.one<{
				token_id: string;
				access_client_id: string;
			}>(
				"SELECT token_id, access_client_id FROM device_access_token WHERE client_id = ?",
				clientId,
			);
			this.store.run(
				`INSERT INTO device_access_token (client_id, token_id, access_client_id, device_name, created_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (client_id) DO UPDATE SET
			   token_id = excluded.token_id,
			   access_client_id = excluded.access_client_id,
			   device_name = excluded.device_name,
			   created_at = excluded.created_at`,
				clientId,
				tokenId,
				accessClientId,
				deviceName,
				Date.now(),
			);
			if (!prev || prev.token_id === tokenId) return null;
			const retired = {
				tokenId: prev.token_id,
				accessClientId: prev.access_client_id,
			};
			this.queueToken(retired);
			return retired;
		});
	}

	/** Records a new agent key (docs/run.md). Returns its id. */
	async agentKeyCreate(name: string, tokenId: string, accessClientId: string): Promise<string> {
		this.requireLive();
		const id = crypto.randomUUID();
		this.store.run(
			"INSERT INTO agent_key (id, name, token_id, access_client_id, created_at) VALUES (?, ?, ?, ?, ?)",
			id,
			name,
			tokenId,
			accessClientId,
			Date.now(),
		);
		return id;
	}

	/** Marks an agent key revoked; /mcp refuses it from now on. Returns its Service Token id. */
	async agentKeyRevoke(id: string): Promise<string | null> {
		this.requireLive();
		return this.store.tx(() => this.retireAgent(id));
	}

	private retireAgent(id: string) {
		const row = this.store.one<{ token_id: string; access_client_id: string }>(
			"SELECT token_id, access_client_id FROM agent_key WHERE id = ? AND revoked_at IS NULL",
			id,
		);
		if (!row) return null;
		const now = Date.now();
		this.queueToken({
			tokenId: row.token_id,
			accessClientId: row.access_client_id,
			agent: `key:${id}`,
		});
		this.store.run("UPDATE agent_key SET revoked_at = ? WHERE id = ?", now, id);
		// The key's grant id (agentCheck): calls already past /mcp are refused too.
		this.store.run(
			"INSERT OR IGNORE INTO revoked_grant (grant_id, revoked_at) VALUES (?, ?)",
			`key:${id}`,
			now,
		);
		return row.token_id;
	}

	/**
	 * Agent keys that aren't revoked, and Access sign-in identities that called /mcp, each with
	 * when it last did.
	 */
	async agents(): Promise<{
		keys: {
			id: string;
			name: string;
			createdAt: string;
			lastUsedAt: string | null;
		}[];
		signIns: { who: string; lastUsedAt: string }[];
	}> {
		this.requireLive(true);
		const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
		const keys = this.store
			.all<{
				id: string;
				name: string;
				created_at: number;
				last_used_at: number | null;
			}>(
				`SELECT k.id, k.name, k.created_at, s.last_used_at FROM agent_key k
				 LEFT JOIN agent_seen s ON s.agent = 'key:' || k.id
				 WHERE k.revoked_at IS NULL ORDER BY k.created_at`,
			)
			.map((r) => ({
				id: r.id,
				name: r.name,
				createdAt: iso(r.created_at) as string,
				lastUsedAt: iso(r.last_used_at),
			}));
		const signIns = this.store
			.all<{ agent: string; last_used_at: number }>(
				"SELECT agent, last_used_at FROM agent_seen WHERE agent LIKE 'access:%' ORDER BY last_used_at DESC",
			)
			.map((r) => ({
				who: r.agent.slice(7),
				lastUsedAt: iso(r.last_used_at) as string,
			}));
		return { keys, signIns };
	}

	/**
	 * Called on every /mcp request that Cloudflare Access let through. A Service Token must be a
	 * live agent key (null refuses it); a person signed in with Managed OAuth is let through. Both
	 * record when they were last seen, at most once a minute. There is no OAuth grant on this
	 * path, so the agent's id stands in as its grant id: every account method refuses an agent
	 * actor without one, and a revoked key's id is in revoked_grant.
	 */
	async agentCheck(
		who: string,
		isHuman: boolean,
	): Promise<{ clientId: string; clientName: string; grantId: string } | null> {
		this.requireLive();
		let agent: string;
		let out: { clientId: string; clientName: string; grantId: string };
		if (isHuman) {
			agent = `access:${who}`;
			out = {
				clientId: `cf-access:${who}`,
				clientName: `Cloudflare Access MCP (${who})`,
				grantId: agent,
			};
		} else {
			const key = this.store.one<{ id: string; name: string }>(
				"SELECT id, name FROM agent_key WHERE access_client_id = ? AND revoked_at IS NULL",
				who,
			);
			if (!key) return null;
			agent = `key:${key.id}`;
			if (this.isRevoked(agent)) return null;
			out = { clientId: agent, clientName: key.name, grantId: agent };
		}
		const now = Date.now();
		this.store.run(
			`INSERT INTO agent_seen (agent, last_used_at) VALUES (?, ?)
			 ON CONFLICT (agent) DO UPDATE SET last_used_at = excluded.last_used_at
			 WHERE agent_seen.last_used_at < excluded.last_used_at - 60000`,
			agent,
			now,
		);
		return out;
	}

	/** Moves a client's token into the retry queue before returning its provider IDs. */
	async takeDeviceAccessToken(
		clientId: string,
	): Promise<{ tokenId: string; accessClientId: string } | null> {
		this.requireLive();
		return this.store.tx(() => this.retireDevice(clientId));
	}

	private retireDevice(clientId: string) {
		const row = this.store.one<{ token_id: string; access_client_id: string }>(
			"SELECT token_id, access_client_id FROM device_access_token WHERE client_id = ?",
			clientId,
		);
		if (!row) return null;
		this.store.run("DELETE FROM device_access_token WHERE client_id = ?", clientId);
		const retired = {
			tokenId: row.token_id,
			accessClientId: row.access_client_id,
		};
		this.queueToken(retired);
		return retired;
	}

	/**
	 * Revocation the provider did on its own (RFC 7009 refresh-token revocation, expiry) skips
	 * revokeGrant() above. The watchdog passes the grants that exist (docs/extensions/apns.md
	 * "Grant revocation"): sockets of other grants close, and PushDevices created by other grants
	 * are destroyed, once older than GRANT_RECONCILE_GRACE_MS (reconcileDevices()), and so are
	 * legacy PushDevices with no `grantId` property. Those of the account token are left alone.
	 */
	async reconcileGrants(
		live: string[],
		graceMs = GRANT_RECONCILE_GRACE_MS,
	): Promise<{ sockets: number; devices: number }> {
		if (this.mode()) return { sockets: 0, devices: 0 };
		const exists = new Set(live);
		const cutoff = Date.now() - graceMs;
		let sockets = 0;
		for (const ws of this.ctx.getWebSockets()) {
			const att = ws.deserializeAttachment() as WsAttachment | null;
			const grantId = att?.session?.grantId;
			if (!grantId || exists.has(grantId) || (att?.openedAt ?? 0) > cutoff) continue;
			try {
				ws.close(WS_CLOSE_AUTH, "token expired or revoked");
			} catch {
				// Already closing.
			}
			sockets++;
		}
		const devices = this.reconcileDevices(live, graceMs);
		return { sockets, devices };
	}

	/**
	 * Destroys PushDevices of grants not in `live` once older than `graceMs`, and legacy
	 * PushDevices with no `grantId` property (docs/extensions/apns.md "Grant revocation").
	 * Activation of a restored object calls it with the provider's grants and zero grace before
	 * the object goes live, so a restored registration of a revoked grant never gets an alert.
	 * Runs in any mode: a quarantined object has no sockets and isn't journaled yet.
	 */
	reconcileDevices(live: string[], graceMs = GRANT_RECONCILE_GRACE_MS): number {
		const mode = this.mode();
		if (mode === "replica" || mode === "fenced") return 0;
		const devices = destroyOrphanDevices(this.store, new Set(live), Date.now() - graceMs);
		if (devices) this.broadcast();
		return devices;
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (household(this.base) && !(await this.refreshBoundMailbox())) return;
		if (!this.checkSocket(ws)) return;
		const size =
			typeof message === "string"
				? new TextEncoder().encode(message).byteLength
				: message.byteLength;
		if (size > CORE_LIMITS.maxSizeRequest) {
			ws.send(
				JSON.stringify({
					"@type": "RequestError",
					type: "urn:ietf:params:jmap:error:limit",
					limit: "maxSizeRequest",
					status: 400,
				}),
			);
			return;
		}
		let msg: Args;
		try {
			msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
		} catch {
			ws.send(
				JSON.stringify({
					"@type": "RequestError",
					type: "urn:ietf:params:jmap:error:notJSON",
					status: 400,
				}),
			);
			return;
		}
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			ws.send(
				JSON.stringify({
					"@type": "RequestError",
					type: "urn:ietf:params:jmap:error:notRequest",
					status: 400,
				}),
			);
			return;
		}
		switch (msg["@type"]) {
			case "Request": {
				const att = ws.deserializeAttachment() as WsAttachment | null;
				if (!att?.actor) return;
				// A socket belongs to one account DO. Never run part of a multi-mailbox batch here.
				if (
					household(this.base) &&
					Array.isArray(msg.methodCalls) &&
					msg.methodCalls.some(
						(call) =>
							Array.isArray(call) &&
							call[0] !== "Core/echo" &&
							call[1] &&
							typeof call[1] === "object" &&
							("#accountId" in call[1] ||
								("accountId" in call[1] && call[1].accountId !== this.env.ACCOUNT_ID)),
					)
				) {
					ws.send(
						JSON.stringify({
							"@type": "RequestError",
							type: "urn:ietf:params:jmap:error:notRequest",
							status: 400,
							detail: "Use HTTPS for shared mailbox requests.",
							...(typeof msg.id === "string" ? { requestId: msg.id } : {}),
						}),
					);
					break;
				}
				const { status, body } = await this.runJmap(msg as unknown as JmapRequest, att.actor);
				if (status === 200 && household(this.base))
					(body as Args).sessionState = String(this.directoryVersion);
				const out =
					status === 200 ? { "@type": "Response", ...body } : { "@type": "RequestError", ...body };
				if (typeof msg.id === "string") (out as Args).requestId = msg.id;
				try {
					ws.send(JSON.stringify(out));
				} catch {
					// The client went away while the request ran; its changes are already committed.
				}
				break;
			}
			case "WebSocketPushEnable": {
				// dataTypes is null (all) or a list of type names (RFC 8887 section 4.3.5.2). Only
				// types this server pushes are kept, once each, so the attachment stays bounded.
				const asked = msg.dataTypes;
				if (
					asked !== undefined &&
					asked !== null &&
					(!Array.isArray(asked) || !asked.every((t) => typeof t === "string"))
				) {
					ws.send(
						JSON.stringify({
							"@type": "RequestError",
							type: "urn:ietf:params:jmap:error:notRequest",
							status: 400,
						}),
					);
					break;
				}
				const types = Array.isArray(asked)
					? PUSH_TYPES.filter((t) => (asked as string[]).includes(t))
					: null;
				ws.serializeAttachment({
					...(ws.deserializeAttachment() as WsAttachment),
					push: true,
					types,
				});
				ws.send(JSON.stringify(this.stateChange(types)));
				break;
			}
			case "WebSocketPushDisable":
				ws.serializeAttachment({
					...(ws.deserializeAttachment() as WsAttachment),
					push: false,
					types: null,
				});
				break;
			default:
				ws.send(
					JSON.stringify({
						"@type": "RequestError",
						type: "urn:ietf:params:jmap:error:notRequest",
						status: 400,
					}),
				);
		}
	}

	override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		// 1005, 1006 and 1015 are reserved and can't be sent back (RFC 6455 section 7.4.1).
		const reply = code === 1005 || code === 1006 || code === 1015 ? 1000 : code;
		try {
			ws.close(reply, "closing");
		} catch {
			// The peer is already gone.
		}
	}

	private stateChange(
		types: string[] | null,
		all: Record<string, string> = this.states(),
		accountId = this.store.accountId,
	): Args {
		const wanted = new Set(types);
		const changed = types
			? Object.fromEntries(Object.entries(all).filter(([t]) => wanted.has(t)))
			: all;
		return {
			"@type": "StateChange",
			changed: { [accountId]: changed },
			// A single mailbox's state can't serve as a resume token for the whole login.
			...(!household(this.base) && { pushState: Object.values(all).join(".") }),
		};
	}

	/** Fan out state strings only. The member's own mailbox owns its device sockets. */
	private async broadcastShared(states: Record<string, string>): Promise<void> {
		const id = this.store.accountId;
		const members = await directory(this.base).sharedAlertMembers(id);
		if (this.mode()) return;
		const deliveries = await Promise.allSettled(
			members.map((member) => sendSharedState(this.base, member, id, states)),
		);
		if (deliveries.some((result) => result.status === "rejected"))
			console.warn("Shared mailbox state delivery incomplete");
	}

	async sharedStateChange(accountId: string, epoch: number, states: Record<string, string>) {
		if (!household(this.base) || this.shared || this.mode() || !this.ctx.getWebSockets().length)
			return;
		// Recheck after the hop. Removal, suspension or a later rejoin invalidates
		// a notification that was already in flight. No await between check and send.
		const member = await directory(this.base).sharedAlertMember(accountId, this.env.ACCOUNT_ID);
		if (!member || member.epoch !== epoch || member.object !== this.env.ACCOUNT_OBJECT) return;
		const touched = SHARED_PUSH_TYPES.filter((type) => typeof states[type] === "string");
		if (touched.length) this.pushChanges(accountId, touched, states);
	}

	/** Sends a StateChange to every push-enabled socket when anything changed. */
	private broadcast(): void {
		if (this.store.takeExpedite()) this.expediteBackup();
		const touched = this.store.takeTouched();
		if (!touched.length) return;
		if (this.shared && !this.mode()) {
			const types = touched.filter((type) => SHARED_PUSH_TYPES.includes(type));
			if (types.length) {
				// Mail has committed. A disconnected member catches up on reconnect or the next poll.
				this.ctx.waitUntil(
					this.broadcastShared(this.states(types)).catch(() => {
						console.warn("Shared mailbox state delivery failed");
					}),
				);
			}
			return;
		}
		this.pushChanges(this.store.accountId, touched);
	}

	private pushChanges(accountId: string, touched: DataType[], all?: Record<string, string>): void {
		// One read of every type's state, shared by all sockets.
		for (const ws of this.ctx.getWebSockets()) {
			const att = ws.deserializeAttachment() as WsAttachment | null;
			if (!att?.push || !this.checkSocket(ws)) continue;
			const asked = att.types ? new Set(att.types) : null;
			const types = asked ? touched.filter((t) => asked.has(t)) : touched;
			if (!types.length) continue;
			try {
				all ??= this.states();
				ws.send(JSON.stringify(this.stateChange(types, all, accountId)));
			} catch {
				// A dead socket is cleaned up by the runtime.
			}
		}
	}

	// -------------------------------------------------------------------------------------------
	// Jobs: one alarm slot, many timers

	/** Jobs that may run in the current mode: a quarantined restore only rebuilds its index. */
	private jobFilter(mode: string | null): string {
		if (mode === "quarantine") return "AND kind = 'reindex'";
		// A missing Google token must not consume pending local edits. Reconnect or an
		// explicit resync clears this mirror's error. A relink invalidates its old binding.
		return `AND (kind != 'google-cal-push' OR NOT json_valid(payload) OR NOT EXISTS (
			SELECT 1 FROM google_cal_sync g
			WHERE g.collection_id=json_extract(job.payload,'$.collectionId')
			AND g.binding=COALESCE(json_extract(job.payload,'$.binding'),'')
			AND g.last_error='missing-oauth-secret'
		))`;
	}

	armAlarm(): void {
		const mode = this.mode();
		// A replica runs nothing; a fenced object must never send, deliver or back up again.
		if (mode === "replica" || mode === "fenced") return;
		// The same filter as alarm(), so a job that can't run never re-arms an immediate alarm.
		let next = this.store.one<{ d: number | null }>(
			`SELECT MIN(due_at) AS d FROM job WHERE state = 'pending' ${this.jobFilter(mode)}`,
		)?.d;
		// Only the live object ships, so only its shipment time may arm the alarm.
		const ship = mode ? undefined : getState(this.ctx.storage.sql, "next_ship");
		if (ship && (next === null || next === undefined || Number(ship) < next)) next = Number(ship);
		if (next === null || next === undefined) return;
		// Fire-and-forget is safe: storage writes are ordered and the output gate holds replies.
		void this.ctx.storage.setAlarm(Math.max(next, Date.now()));
	}

	override async alarm(): Promise<void> {
		if (household(this.base) && !(await this.refreshBoundMailbox())) return;
		const mode = this.mode();
		if (mode === "replica" || mode === "fenced") return;
		const store = this.store;
		const started = Date.now();
		const ship = getState(this.ctx.storage.sql, "next_ship");
		if (ship && (mode || Number(ship) <= started)) {
			setState(this.ctx.storage.sql, "next_ship", null);
			if (!mode) await this.backup(false).catch((e) => console.error("journal shipment failed", e));
		}
		// A quarantined restore only rebuilds its search index.
		const kinds = this.jobFilter(mode);
		const generation = getState(this.ctx.storage.sql, "handoff_gen") ?? "0";
		const current = () =>
			this.mode() === mode && (getState(this.ctx.storage.sql, "handoff_gen") ?? "0") === generation;
		while (Date.now() - started < JOB_BUDGET_MS) {
			// fence() or a fence and rollback may have run while a job awaited: nothing more runs
			// in this pass (unfence() rearms the alarm).
			if (!current()) break;
			const job = store.tx(() => {
				const j = store.one<{
					id: number;
					kind: string;
					payload: string;
					attempts: number;
				}>(
					`SELECT id, kind, payload, attempts FROM job WHERE state = 'pending' AND due_at <= ? ${kinds} ORDER BY due_at LIMIT 1`,
					Date.now(),
				);
				if (j)
					store.run(
						"UPDATE job SET state = 'running', lease_until = ?, attempts = attempts + 1 WHERE id = ?",
						Date.now() + 5 * 60_000,
						j.id,
					);
				return j;
			});
			if (!job) break;
			try {
				const done = await this.runJob(job.kind, JSON.parse(job.payload) as Args);
				if (!current()) break;
				if (typeof done === "number")
					// A chosen retry time (a send's daily-limit deferral) isn't a failure.
					store.run(
						"UPDATE job SET state = 'pending', due_at = ?, attempts = 0 WHERE id = ?",
						done,
						job.id,
					);
				else if (done)
					store.run(
						"UPDATE job SET state = 'done', last_error = NULL, done_at = ? WHERE id = ?",
						Date.now(),
						job.id,
					);
				else
					store.run(
						"UPDATE job SET state = 'pending', due_at = ? WHERE id = ?",
						Date.now() + backoff(job.attempts),
						job.id,
					);
			} catch (e) {
				if (!current()) break;
				const dead = job.attempts + 1 >= 8;
				store.run(
					"UPDATE job SET state = ?, due_at = ?, last_error = ? WHERE id = ?",
					dead ? "dead" : "pending",
					Date.now() + backoff(job.attempts),
					(e as Error).message,
					job.id,
				);
				if (dead && job.kind === "google-cal-push")
					store.tx(() => recoverGooglePush(store, job.id, Date.now()));
				console.error("job failed", job.kind, e);
			}
			this.broadcast();
		}
		// Not after a fence (or unfence) during the loop: this object no longer writes as before.
		if (current())
			store.run("DELETE FROM job WHERE state = 'done' AND due_at < ?", Date.now() - 7 * 86_400_000);
		this.armAlarm();
	}

	/** True when done, false to retry with backoff, or the time to run it again. */
	private async runJob(kind: string, payload: Args): Promise<boolean | number> {
		const sql = this.ctx.storage.sql;
		// The handoff generation the job (a send's claim) started in, before any await.
		const generation = getState(sql, "handoff_gen") ?? "0";
		const deps = {
			store: this.store,
			bucket: this.env.BLOBS,
			email: this.env.EMAIL,
			// fence() and unfence() may run while a send awaits its snapshot: checked right before
			// transport. Live again after a rollback isn't enough: the attempt spanned a handoff.
			owned: () => !this.mode() && (getState(sql, "handoff_gen") ?? "0") === generation,
			live: () => !this.mode(),
			sendEnabled: String(this.env.SEND_ENABLED) === "true",
			allowedSenders: this.allowedSenders(),
			smtp: {
				connect: (host: string, port: number, secureTransport: "on" | "starttls") =>
					connect(
						{ hostname: host, port },
						{ secureTransport, allowHalfOpen: false },
					) as SmtpSocket,
				secret: (name: string) => {
					// Only SMTP_* secrets, whatever the caller passes.
					if (!SMTP_SECRET_NAME.test(name)) return undefined;
					const v = (this.env as unknown as Record<string, unknown>)[name];
					return typeof v === "string" && v ? v : undefined;
				},
				resolve: async (ref: string) => {
					const id = parseSmtpServerRef(ref);
					if (!id) return { error: `invalid SMTP server reference ${ref}` };
					return resolveSmtpServer(this.store, this.env.MAIL_SMTP_KEY, id);
				},
				routes: smtpRoutes(this.store),
				ehlo: new URL(this.env.PUBLIC_ORIGIN).hostname,
			},
			...(this.env.TRACKING_HMAC_KEY
				? {
						tracking: {
							key: this.env.TRACKING_HMAC_KEY,
							host: trackingHost(this.env),
							...(household(this.base) ? { accountId: this.env.ACCOUNT_ID } : {}),
						},
					}
				: {}),
		};
		switch (kind) {
			case "gmail-sync":
				await runGmailJob(
					this.store.guarded(() => this.requireLive()),
					this.env,
					payload,
				);
				this.broadcast();
				return true;
			case "send": {
				// Tracked so fence() can wait for a send already in transport.
				const id = payload.submissionId as string;
				if (this.shared) {
					// A queued reply still belongs to its author, including after a quota deferral.
					const author = this.store.one<{ actor: string | null }>(
						"SELECT actor FROM household_activity WHERE kind='EmailSubmission' AND item=? AND op='c' ORDER BY seq LIMIT 1",
						id,
					)?.actor;
					const allowed =
						author && (await directory(this.base).authorizedSender(this.env.ACCOUNT_ID, author));
					if (!deps.owned()) return false;
					if (!allowed) {
						this.store.tx(() => {
							if (
								!this.store.one("SELECT 1 AS queued FROM outbox WHERE id=? AND state='queued'", id)
							)
								return;
							this.store.run(
								"UPDATE outbox SET state='held',error='Shared sending permission changed' WHERE id=?",
								id,
							);
							this.store.change("EmailSubmission", id, "u");
						});
						return true;
					}
				}
				const attemptId = newId("a");
				const run = runSend(deps, id, attemptId);
				this.sending.set(id, { run, attemptId });
				this.captured?.add(attemptId);
				const forget = () => {
					if (this.sending.get(id)?.run === run) this.sending.delete(id);
				};
				run.then(forget, forget);
				return run;
			}
			case "reconcile":
				reconcile(this.store, payload.submissionId as string, payload.attemptId as string);
				return true;
			case "sentcopy":
				await runSentCopy(deps, payload.submissionId as string);
				return true;
			case "unsnooze":
				runUnsnooze(this.store, payload as { snoozeId: string; until: string });
				return true;
			case "alert":
				await runAlert(
					this.store,
					apnsConfig(this.env),
					payload as Parameters<typeof runAlert>[2],
					undefined,
					(message) => this.notifyMembers(message),
				);
				return true;
			case "index-filenames":
				backfillFilenames(this.store, Number(payload.after ?? 0));
				return true;
			case "reindex":
				await this.reindex(Number(payload.after ?? 0), Number(payload.tries ?? 0));
				return true;
			case "davbounds":
				// A cursor from another BOUNDS_VERSION skipped rows that are stale now: start over.
				rebuildBounds(this.store, payload.v === BOUNDS_VERSION ? String(payload.after ?? "") : "");
				return true;
			case "order-history":
				return this.orderHistory(
					Number(payload.since),
					Number(payload.last),
					Number(payload.after),
					deps.owned,
				);
			case "retriage":
				await this.retriage(
					payload as {
						beforeAt?: number;
						beforeId?: string;
						force?: boolean;
						contextual?: boolean;
					},
				);
				return true;
			case "triage-ignored":
				sweepIgnored(this.store);
				return true;
			case "spam-train":
				trainSpam(this.store);
				return true;
			case "triage-train":
				runTriageTrain(
					this.store,
					this.allowedSenders(),
					this.env.PRIMARY_DOMAIN,
					payload as TrainPayload,
				);
				return true;
			case "triage-rollups":
				if (this.aiEnabled()) {
					this.store.tx(() =>
						refreshRollupPage(
							this.store,
							payload.categories as string[],
							String(payload.after ?? ""),
						),
					);
				}
				return true;
			case "triage-classify": {
				const p = payload as unknown as TriageClassifyPayload;
				if (p.inboxOnly && !inboxCandidate(this.store, p.emailId)) return true;
				let raw: Uint8Array | undefined;
				// A restore from Archive or Junk may never have had a triage row.
				if (
					p.inboxOnly &&
					!p.rollupOnly &&
					!this.store.one("SELECT 1 FROM triage WHERE email_id=?", p.emailId)
				) {
					const e = this.store.one<{ blob_id: string; rcpt_to: string | null }>(
						"SELECT e.blob_id,r.rcpt_to FROM email e LEFT JOIN receipt r ON r.id=e.receipt_id WHERE e.id=?",
						p.emailId,
					);
					if (!e) return true;
					const bytes = await readBlob(this.env.BLOBS, e.blob_id);
					if (!deps.owned()) return false;
					if (!inboxCandidate(this.store, p.emailId)) return true;
					if (!bytes) throw new Error("Missing blob for Inbox triage");
					raw = bytes;
					if (!this.store.one("SELECT 1 FROM triage WHERE email_id=?", p.emailId)) {
						const parsed = parseEmail(bytes);
						const t = runTriage(
							this.store,
							parsed,
							this.allowedSenders(),
							[],
							e.rcpt_to ? [e.rcpt_to] : [],
							this.env.PRIMARY_DOMAIN,
							p.emailId,
							undefined,
							bytes,
						);
						this.store.tx(() => upsertTriage(this.store, p.emailId, t));
						this.broadcast();
						if (!t.needsContextual) return true;
						p.rollupOnly = !!t.rollupOnly;
					}
				}
				if (!this.aiEnabled()) {
					if (p.deferAlert && p.fallbackKind) {
						this.store.tx(() => {
							this.store.enqueueJob("alert", Date.now(), {
								emailId: p.emailId,
								kind: p.fallbackKind,
							});
						});
						this.armAlarm();
					}
					return true;
				}
				const ok = await runTriageClassify(
					{
						raw,
						store: this.store,
						ai: courierAi(this.store, this.env.TRIAGE_AI),
						bucket: this.env.BLOBS,
						own: this.allowedSenders(),
						primaryDomain: this.env.PRIMARY_DOMAIN,
						model: this.env.TRIAGE_AI_MODEL,
						scheduled: () => this.armAlarm(),
						owned: deps.owned,
					},
					p,
				);
				this.broadcast();
				return ok;
			}
			case "triage-embed": {
				if (!this.aiEnabled()) return true;
				const updated = await runTriageEmbed(
					this.store,
					courierAi(this.store, this.env.TRIAGE_AI),
					payload as unknown as TriageEmbedPayload,
					{
						allowedSenders: this.allowedSenders(),
						scheduled: () => this.armAlarm(),
						contextual: true,
					},
				);
				if (updated) this.broadcast();
				return true;
			}
			case "marketing-digest": {
				const digest = await generateMarketingDigest(
					this.store,
					this.aiEnabled() ? courierAi(this.store, this.env.TRIAGE_AI) : undefined,
					this.allowedSenders(),
					{ skipIfEmpty: true },
				);
				if (digest) this.broadcast();
				return true;
			}
			case "route-forward": {
				const ok = await runRouteForward(deps, payload as unknown as RouteForwardPayload);
				this.broadcast();
				return ok;
			}
			case "vacation-reply": {
				return runVacationReply(
					{
						store: this.store,
						...(this.env.EMAIL ? { email: this.env.EMAIL } : {}),
						sendEnabled: String(this.env.SEND_ENABLED) === "true",
					},
					payload as unknown as VacationReplyPayload,
				);
			}
			case "itip":
				await runItipOut(
					{
						store: this.store,
						bucket: this.env.BLOBS,
						domain: this.env.PRIMARY_DOMAIN,
						sendEnabled: String(this.env.SEND_ENABLED) === "true",
					},
					payload.id as string,
				);
				return true;
			case "event-alert":
				await runEventAlert(
					this.store,
					apnsConfig(this.env),
					new Set(this.allowedSenders().map((x) => x.toLowerCase())),
					payload as { objectId: string; due: number },
				);
				return true;
			case "event-alert-rebuild": {
				const next = rebuildEventAlerts(
					this.store,
					new Set(this.allowedSenders().map((x) => x.toLowerCase())),
					String(payload.after ?? ""),
				);
				if (next !== null)
					this.store.enqueueJob("event-alert-rebuild", Date.now(), {
						after: next,
					});
				return true;
			}
			case "itip-hold": {
				const again = runHold(
					this.store,
					payload.uid as string,
					new Set(this.allowedSenders().map((x) => x.toLowerCase())),
					Date.now(),
				);
				if (again !== null) this.store.enqueueJob("itip-hold", again, { uid: payload.uid });
				return true;
			}
			case "gc":
				await this.gc(
					Date.now(),
					typeof payload.floor === "number" ? { floor: payload.floor } : undefined,
				);
				return true;
			case "imip":
				await runImipIn(
					{
						store: this.store,
						bucket: this.env.BLOBS,
						accountId: this.env.ACCOUNT_ID,
						addresses: this.allowedSenders(),
					},
					payload.emailId as string,
				);
				{
					const m = this.store.one<{ method: string; state: string }>(
						"SELECT method, state FROM itip_message WHERE direction = 'in' AND email_id = ? LIMIT 1",
						payload.emailId as string,
					);
					const invite = m?.state === "applied" && m.method === "REQUEST" && !payload.quiet;
					const alert = invite ? "invite" : payload.kind;
					if (alert)
						this.store.enqueueJob("alert", Date.now(), {
							emailId: payload.emailId,
							kind: alert,
						});
				}
				return true;
			case "feed":
				if (
					await runFeed(
						{
							store: this.store,
							secret: this.env.FEED_URL_KEY,
							domain: this.env.PRIMARY_DOMAIN,
							fetcher: (url, init) => fetch(url, init),
							addresses: this.allowedSenders(),
							owned: () => !this.mode(),
						},
						payload as { feedId: string; gen: number },
					)
				)
					this.broadcast();
				return true;
			case "google-cal-pull":
				if (
					await runGoogleCalPull(
						this.googleDeps(),
						payload as { collectionId: string; gen: number },
					)
				)
					this.broadcast();
				return true;
			case "google-cal-sweep": {
				const { id, binding } = payload as { id: string; binding: string };
				const sync = this.store.one<{ binding: string }>(
					"SELECT binding FROM google_cal_sync WHERE collection_id=? AND sync_token IS NOT NULL",
					id,
				);
				if (
					sync?.binding === binding &&
					this.store.tx(() =>
						sweepMissing(
							this.store,
							new DavHandler(this.store, this.store.accountId, this.allowedSenders()),
							id,
							binding,
							Date.now(),
						),
					)
				)
					this.broadcast();
				return true;
			}
			case "google-cal-push": {
				const result = await runGoogleCalPush(
					this.googleDeps(),
					payload as {
						collectionId: string;
						uid: string;
						seq: number;
						deleted: boolean;
					},
				);
				if (result === "reconnect") return Date.now();
				if (result) this.broadcast();
				return true;
			}
			case "cal-sync-apply": {
				if (this.mode()) return true;
				const store = this.store;
				const now = Date.now();
				const addresses = this.allowedSenders();
				const res = store.tx(() => {
					const rule = store.one<RuleRow>(
						"SELECT * FROM cal_sync_rule WHERE id = ? AND state = 'on' AND apply_due IS NOT NULL",
						payload.ruleId as string,
					);
					// Paused, deleted, or already run by an earlier job.
					if (!rule) return null;
					store.run("UPDATE cal_sync_rule SET apply_due = NULL WHERE id = ?", rule.id);
					const applied = applyRule(
						store,
						new DavHandler(store, store.accountId, addresses),
						rule,
						new Set(addresses.map((a) => a.toLowerCase())),
						now,
					);
					if (applied.more) scheduleRule(store, rule.id, now + 60_000);
					return applied;
				});
				if (res && res.added + res.updated + res.removed > 0) this.broadcast();
				return true;
			}
			case "cal-sync-check": {
				if (this.mode()) return true;
				const store = this.store;
				const now = Date.now();
				return store.tx(() => {
					const rules = store.all<{ id: string }>(
						"SELECT id FROM cal_sync_rule WHERE state = 'on'",
					);
					for (const r of rules) scheduleRule(store, r.id, now);
					trimSyncLog(store);
					// Runs again tomorrow while any rule exists; scheduleRule queues it otherwise.
					return store.one("SELECT 1 FROM cal_sync_rule") ? nextCheck(now) : true;
				});
			}
			case "event-alert-snooze":
				await runEventSnooze(
					this.store,
					apnsConfig(this.env),
					payload as { objectId: string; start: number; rid: number | null },
					Date.now(),
					undefined,
					new Set(this.allowedSenders()),
				);
				return true;
			case "login-expire":
				if (
					this.store.tx(() =>
						expireLoginEmail(this.store, String(payload.emailId ?? ""), payload.markRead !== false),
					)
				)
					this.broadcast();
				return true;
			default:
				throw new Error(`unknown job ${kind}`);
		}
	}

	/**
	 * Watchdog (cron every 5 minutes): re-arms a missing alarm, re-enqueues receipts stuck in
	 * `received`, and reports how overdue the oldest job is.
	 */
	async tick(): Promise<{
		overdueMs: number;
		requeued: number;
		backupError: string | null;
		forwards: ForwardProblem[];
		receipts: ReceiptProblem[];
		sentCopies?: SentCopyProblem[];
	}> {
		if (this.mode())
			return {
				overdueMs: 0,
				requeued: 0,
				backupError: `mode ${this.mode()}`,
				forwards: [],
				receipts: [],
				sentCopies: [],
			};
		// The replica checkpoint can take minutes; the cron's alerts don't wait for it. Its last
		// outcome, recorded by an earlier run, is reported instead.
		const backupError =
			(await this.backup(false).then(
				() => null,
				(e: Error) => e.message,
			)) ?? this.replicaProblem();
		const store = this.store;
		const now = Date.now();
		store.run("UPDATE job SET state = 'pending' WHERE state = 'running' AND lease_until < ?", now);
		const oldest = store.one<{ d: number | null }>(
			`SELECT MIN(due_at) AS d FROM job WHERE state = 'pending' ${this.jobFilter(null)}`,
		)?.d;
		// Fewest re-enqueues first, so a receipt that keeps failing never starves newer ones. After
		// RECEIPT_MAX_SWEEPS it is marked failed and alerted once.
		const stuck = store.all<{ id: string; sweeps: number }>(
			`SELECT id, sweeps FROM receipt WHERE status = 'received' AND received_at < ?
				AND (swept_at IS NULL OR swept_at < ?) ORDER BY sweeps, received_at LIMIT 100`,
			now - RECEIPT_SWEEP_AFTER_MS,
			now - RECEIPT_SWEEP_COOLDOWN_MS,
		);
		store.tx(() => {
			for (const r of stuck)
				if (r.sweeps >= RECEIPT_MAX_SWEEPS)
					this.markFailed(r.id, `not ingested after ${r.sweeps} re-enqueues`);
		});
		// A re-enqueue counts only once the queue took it.
		const requeue: string[] = [];
		for (const r of stuck) {
			if (r.sweeps >= RECEIPT_MAX_SWEEPS) continue;
			const msg: IngestMessage = {
				receiptId: r.id,
				accountId: store.accountId,
			};
			try {
				await this.env.INGEST_QUEUE.send(msg);
			} catch (e) {
				console.error("receipt re-enqueue failed; the next run tries again", r.id, e);
				break;
			}
			store.run(
				"UPDATE receipt SET sweeps = sweeps + 1, swept_at = ? WHERE id = ? AND status = 'received'",
				now,
				r.id,
			);
			requeue.push(r.id);
		}
		if (!store.one("SELECT 1 AS x FROM job WHERE kind = 'gc' AND state IN ('pending', 'running')"))
			store.enqueueJob("gc", now);
		if (
			!store.one(
				"SELECT 1 AS x FROM job WHERE kind = 'triage-train' AND state IN ('pending', 'running')",
			)
		)
			store.enqueueJob("triage-train", now + TRAIN_DAILY_MS, {});
		queueSpamTraining(store, now);
		if (
			isMarketingDigestDue(store, now) &&
			!store.one(
				"SELECT 1 AS x FROM job WHERE kind = 'marketing-digest' AND state IN ('pending', 'running')",
			)
		)
			store.enqueueJob("marketing-digest", now, {});
		this.maybeEnqueueRetriage(store);
		store.run(
			"UPDATE receipt SET forward_state = 'unknown', updated_at = ? WHERE forward_state = 'pending' AND received_at < ?",
			now,
			now - FORWARD_UNKNOWN_AFTER_MS,
		);
		// After every job this run enqueued, so the alarm covers them.
		this.armAlarm();
		return {
			overdueMs: oldest ? Math.max(0, Date.now() - oldest) : 0,
			requeued: requeue.length,
			backupError,
			forwards: this.forwardProblems(true),
			receipts: store.all<ReceiptProblem>(
				`SELECT id AS receiptId, error, received_at AS receivedAt FROM receipt
				WHERE status = 'failed' AND failed_alerted_at IS NULL ORDER BY received_at LIMIT 200`,
			),
			sentCopies: this.sentCopyProblems({ unalerted: true }),
		};
	}

	/**
	 * Accepted submissions whose Sent copy job is dead and not retried, by submission id after
	 * `o.after`. `unalerted` limits to those whose newest dead job wasn't alerted yet (meta
	 * `sentcopy_alerted:<submissionId>` holds the job id alerted), oldest job first; `id` to one
	 * submission.
	 */
	private sentCopyProblems(
		o: { unalerted?: boolean; id?: string; after?: string; limit?: number } = {},
	): SentCopyProblem[] {
		return this.store
			.all<{
				submissionId: string;
				hidden: number;
				acceptedAt: number | null;
				error: string | null;
				jobId: number;
			}>(
				`SELECT * FROM (
					SELECT o.id AS submissionId, o.hidden AS hidden, o.released_at AS acceptedAt,
						MAX(j.id) AS jobId, j.last_error AS error
					FROM job j JOIN outbox o ON o.id = json_extract(j.payload, '$.submissionId')
					WHERE j.kind = 'sentcopy' AND j.state = 'dead' AND o.state = 'accepted'
						AND o.sent_copy_id IS NULL AND (? IS NULL OR o.id = ?) AND o.id > ?
						AND NOT EXISTS (SELECT 1 FROM job k WHERE k.kind = 'sentcopy'
							AND k.state IN ('pending', 'running')
							AND json_extract(k.payload, '$.submissionId') = o.id)
					GROUP BY o.id
				) p
				WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM meta m
					WHERE m.key = 'sentcopy_alerted:' || p.submissionId
					AND CAST(m.value AS INTEGER) >= p.jobId)
				ORDER BY ${o.unalerted ? "jobId" : "submissionId"} LIMIT ?`,
				o.id ?? null,
				o.id ?? null,
				o.after ?? "",
				o.unalerted ? 1 : 0,
				o.limit ?? 200,
			)
			.map((r) => ({ ...r, hidden: r.hidden === 1 }));
	}

	/** The watchdog alerted on these Sent copy problems, each up to the job it named. */
	async markSentCopiesAlerted(alerted: { submissionId: string; jobId: number }[]): Promise<void> {
		this.requireLive();
		const store = this.store;
		store.tx(() => {
			for (const a of alerted) {
				const key = `sentcopy_alerted:${a.submissionId}`;
				if (a.jobId > Number(store.meta(key) ?? 0)) store.setMeta(key, String(a.jobId));
			}
		});
	}

	/**
	 * Open Sent copy problems, for GET /admin/sentcopies: up to `limit` by submission id after
	 * `after`. `next` is the cursor for the following page, or null after the last.
	 */
	async listSentCopyProblems(
		after = "",
		limit = 200,
	): Promise<{ problems: SentCopyProblem[]; next: string | null }> {
		this.requireLive(true);
		const n = Math.max(1, Math.min(200, Math.floor(limit) || 200));
		const problems = this.sentCopyProblems({ after, limit: n + 1 });
		const page = problems.slice(0, n);
		return {
			problems: page,
			next: problems.length > n ? (page.at(-1)?.submissionId ?? null) : null,
		};
	}

	/**
	 * Runs a dead Sent copy job again (POST /admin/sentcopies/<id>/retry), or gives up on the copy
	 * (`discard`): a hidden submission is then deleted, so its snapshot blob can be collected.
	 * False if the submission has no open problem.
	 */
	async resolveSentCopy(submissionId: string, action: "retry" | "discard"): Promise<boolean> {
		this.requireLive();
		const store = this.store;
		if (!this.sentCopyProblems({ id: submissionId, limit: 1 }).length) return false;
		store.tx(() => {
			store.run(
				`UPDATE job SET state = 'done', done_at = ? WHERE kind = 'sentcopy' AND state = 'dead'
				AND json_extract(payload, '$.submissionId') = ?`,
				Date.now(),
				submissionId,
			);
			store.run("DELETE FROM meta WHERE key = ?", `sentcopy_alerted:${submissionId}`);
			if (action === "retry") store.enqueueJob("sentcopy", Date.now(), { submissionId });
			else if (store.one("SELECT 1 AS x FROM outbox WHERE id = ? AND hidden = 1", submissionId)) {
				store.run("DELETE FROM outbox WHERE id = ?", submissionId);
				store.run("DELETE FROM recipient_status WHERE submission_id = ?", submissionId);
			}
		});
		this.armAlarm();
		return true;
	}

	/** The watchdog alerted on these failed receipts. */
	async markReceiptsAlerted(receiptIds: string[]): Promise<void> {
		this.requireLive();
		const store = this.store;
		store.tx(() => {
			for (const id of receiptIds)
				store.run(
					"UPDATE receipt SET failed_alerted_at = ? WHERE id = ? AND failed_alerted_at IS NULL",
					Date.now(),
					id,
				);
		});
	}

	/** Re-enqueues a failed receipt (POST /admin/receipts/<id>/retry). False if it isn't failed. */
	async retryReceipt(receiptId: string): Promise<boolean> {
		this.requireLive();
		const store = this.store;
		if (!store.one("SELECT 1 AS x FROM receipt WHERE id = ? AND status = 'failed'", receiptId))
			return false;
		store.run(
			`UPDATE receipt SET status = 'received', error = NULL, sweeps = 0, swept_at = ?,
				failed_alerted_at = NULL, updated_at = ? WHERE id = ?`,
			Date.now(),
			Date.now(),
			receiptId,
		);
		const msg: IngestMessage = { receiptId, accountId: store.accountId };
		await this.env.INGEST_QUEUE.send(msg);
		return true;
	}

	/** The replica's last reported failure, or a checkpoint that fell behind. */
	private replicaProblem(): string | null {
		const sql = this.ctx.storage.sql;
		const error = getState(sql, "replica_error");
		if (error) return `replica: ${error}`;
		const ok = Number(getState(sql, "replica_ok_at") ?? 0);
		if (ok && Date.now() - ok > REPLICA_STALE_MS)
			return `replica checkpoint is ${Math.round((Date.now() - ok) / 3_600_000)} hours behind`;
		return null;
	}

	/** Records the replica's outcome for the watchdog. */
	private noteReplica(r: ReplicaStatus | null, error: string | null): void {
		const sql = this.ctx.storage.sql;
		this.ctx.storage.transactionSync(() => {
			setState(sql, "replica_error", error);
			// Current when the checkpoint holds everything applied; otherwise as old as it is.
			if (r)
				setState(sql, "replica_ok_at", r.applied === r.checkpoint ? Date.now() : r.checkpointAt);
		});
	}

	/** Failed or unknown shadow forwards not yet resolved; `unalerted` limits to new ones. */
	private forwardProblems(unalerted: boolean): ForwardProblem[] {
		return this.store.all<ForwardProblem>(
			`SELECT id AS receiptId, forward_state AS state, forward_to AS forwardTo, received_at AS receivedAt,
				mail_from AS mailFrom, forward_alerted_at AS alertedAt
			FROM receipt WHERE forward_state IN ('failed', 'unknown') AND forward_resolved_at IS NULL
			${unalerted ? "AND forward_alerted_at IS NULL" : ""} ORDER BY received_at LIMIT 200`,
		);
	}

	/** The watchdog alerted on these forwards. */
	async markForwardsAlerted(receiptIds: string[]): Promise<void> {
		this.requireLive();
		const store = this.store;
		store.tx(() => {
			for (const id of receiptIds)
				store.run(
					"UPDATE receipt SET forward_alerted_at = ? WHERE id = ? AND forward_alerted_at IS NULL",
					Date.now(),
					id,
				);
		});
	}

	/** Open forward problems, for GET /admin/forwards. */
	async listForwardProblems(): Promise<ForwardProblem[]> {
		this.requireLive(true);
		return this.forwardProblems(false);
	}

	/** The owner confirmed the message reached Gmail, or decided it needn't. False if not open. */
	async resolveForward(receiptId: string): Promise<boolean> {
		this.requireLive();
		const store = this.store;
		const open = store.one(
			"SELECT 1 AS x FROM receipt WHERE id = ? AND forward_state IN ('failed', 'unknown') AND forward_resolved_at IS NULL",
			receiptId,
		);
		if (!open) return false;
		store.run("UPDATE receipt SET forward_resolved_at = ? WHERE id = ?", Date.now(), receiptId);
		return true;
	}

	// -------------------------------------------------------------------------------------------
	// Backup and restore

	private backupRun: Promise<unknown> | null = null;

	/** Runs `fn` after any backup step already running on this object, never concurrently. */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = (this.backupRun ?? Promise.resolve()).then(fn);
		this.backupRun = run.catch(() => {});
		return run;
	}

	private expediteBackup(): void {
		if (this.mode()) return;
		const sql = this.ctx.storage.sql;
		const due = Date.now() + EXPEDITE_MS;
		const current = getState(sql, "next_ship");
		if (!current || Number(current) > due) setState(sql, "next_ship", due);
	}

	private replicaName(): string {
		return `replica:${getState(this.ctx.storage.sql, "self") ?? objectName(this.env)}`;
	}

	/**
	 * Live object: takes the first checkpoint of the epoch if there is none, ships the journal,
	 * then lets the replica catch up. Runs from the watchdog and 15 s after destroys.
	 */
	async backup(waitForReplica = true): Promise<{
		epoch: string;
		shipped: number;
		files: number;
		replica: ReplicaStatus | { error: string } | { pending: true };
	}> {
		return this.serial(async () => {
			if (this.mode()) throw new Error(`backup runs on the live object, not a ${this.mode()}`);
			const sql = this.ctx.storage.sql;
			const epoch = this.store.epoch();
			const key = this.env.BACKUP_HMAC_KEY;
			// Signing starts: a lagging replica or a restore still accepts what was shipped unsigned
			// (src/backup/sign.ts recordCutover), and nothing after it.
			if (key && getState(sql, "hmac_since") !== "1") {
				await recordCutover(this.env.BLOBS, key, epoch, Number(getState(sql, "shipped") ?? 0));
				setState(sql, "hmac_since", 1);
			}
			if (getState(sql, "base_epoch") !== epoch) {
				if (sql.databaseSize > SNAPSHOT_LIMIT_BYTES)
					throw new Error("no checkpoint for this epoch and the database is too large to snapshot");
				const journalId = maxJournalId(sql);
				await snapshotCheckpoint(
					sql,
					this.env.BLOBS,
					{
						accountId: this.env.ACCOUNT_ID,
						epoch,
						schemaVersion: this.schemaVersion,
						journalId,
					},
					this.env.BACKUP_HMAC_KEY,
				);
				this.ctx.storage.transactionSync(() => {
					sql.exec("DELETE FROM journal WHERE id <= ?", journalId);
					setState(sql, "shipped", journalId);
					setState(sql, "base_epoch", epoch);
					setState(sql, "replica_ok_at", Date.now());
				});
			}
			const { more, ...r } = await shipJournal(
				this.ctx.storage,
				this.env.BLOBS,
				epoch,
				this.env.BACKUP_HMAC_KEY,
			);
			// A backlog ships a batch per alarm, between jobs.
			if (more) {
				setState(sql, "next_ship", Date.now());
				this.armAlarm();
			}
			const follow = namedStub(this.env, this.replicaName())
				.replicate(epoch)
				.then(
					(s) => {
						this.noteReplica(s, null);
						return s;
					},
					(e: Error) => {
						console.error("replica failed", e);
						this.noteReplica(null, e.message);
						return { error: e.message };
					},
				);
			// The alarm doesn't wait: a nightly checkpoint on the replica can take minutes, and jobs
			// here (sends, alerts) must not wait behind it.
			if (!waitForReplica) {
				this.ctx.waitUntil(follow);
				return { epoch, ...r, replica: { pending: true as const } };
			}
			return { epoch, ...r, replica: await follow };
		});
	}

	/**
	 * Replica: follows the live object's journal and writes the nightly checkpoint. It is never
	 * routed to and runs no jobs. A new epoch replaces its contents with that epoch's checkpoint.
	 */
	async replicate(epoch: string, forceCheckpoint = false): Promise<ReplicaStatus> {
		return this.serial(async () => {
			const storage = this.ctx.storage;
			const sql = storage.sql;
			const mode = this.mode();
			if (mode && mode !== "replica") throw new Error(`object is a ${mode}`);
			if (!mode) {
				if (this.storeCache) throw new Error("object has served requests; not a replica");
				setState(sql, "mode", "replica");
			}
			if (getState(sql, "epoch") !== epoch) {
				wipe(storage);
				setState(sql, "epoch", null);
				const m = await loadLatestCheckpoint(
					storage,
					this.env.BLOBS,
					{
						epoch,
						hmacKey: this.env.BACKUP_HMAC_KEY,
						schemaVersion: this.schemaVersion,
						accountId: this.env.ACCOUNT_ID,
					},
					() => wipe(storage),
				);
				if (!m) throw new Error(`no checkpoint for epoch ${epoch}`);
				storage.transactionSync(() => {
					setState(sql, "epoch", epoch);
					setState(sql, "applied", m.journalId);
					setState(sql, "resume_from", null);
					setState(sql, "ckpt_id", m.journalId);
					setState(sql, "ckpt_at", Date.parse(m.createdAt));
				});
			}
			const { applied, midFile } = await applyJournal(
				storage,
				this.env.BLOBS,
				epoch,
				Number(getState(sql, "applied") ?? 0),
				undefined,
				this.env.BACKUP_HMAC_KEY,
			);
			// Replayed deletes fired the GC triggers; only the live object collects blobs.
			sql.exec("DELETE FROM gc_candidate");
			let checkpoint = Number(getState(sql, "ckpt_id") ?? 0);
			let checkpointAt = Number(getState(sql, "ckpt_at") ?? 0);
			const due = Date.now() - checkpointAt > CHECKPOINT_EVERY_MS && applied > checkpoint;
			// Replay stopped inside a file (interrupted): checkpoint only at a file boundary.
			if (forceCheckpoint && midFile)
				throw new Error(`replica stopped inside a journal file at ${applied}; replicate again`);
			if (forceCheckpoint || (due && !midFile)) {
				await writeCheckpoint(
					sql,
					this.env.BLOBS,
					{
						accountId: this.env.ACCOUNT_ID,
						epoch,
						schemaVersion: this.schemaVersion,
						journalId: applied,
					},
					this.env.BACKUP_HMAC_KEY,
				);
				checkpoint = applied;
				checkpointAt = Date.now();
				storage.transactionSync(() => {
					setState(sql, "ckpt_id", checkpoint);
					setState(sql, "ckpt_at", checkpointAt);
				});
			}
			return { epoch, applied, checkpoint, checkpointAt };
		});
	}

	/**
	 * Restores into this object, which must be new. It stays quarantined (no jobs but reindexing,
	 * no backups) until activate().
	 */
	async restore(o: RestoreOptions): Promise<RestoreReport> {
		return this.serial(async () => {
			const storage = this.ctx.storage;
			const sql = storage.sql;
			// A restore that failed or timed out partway (never finalized) can be run again: it
			// starts over from an empty database. Anything else must be a new object.
			const retry =
				this.mode() === "quarantine" &&
				getState(sql, "self") === o.self &&
				getState(sql, "finalized") !== "1" &&
				getState(sql, "drill_done") !== "1";
			if (retry) {
				wipe(storage);
				storage.transactionSync(() => {
					sql.exec("DELETE FROM email_fts");
					sql.exec("DELETE FROM email_fts_names");
					sql.exec("DELETE FROM journal");
					sql.exec("DELETE FROM backup_state WHERE key NOT IN ('mode', 'self')");
				});
				this.storeCache = undefined;
			} else {
				const used = sql.exec("SELECT 1 FROM meta LIMIT 1").toArray().length > 0;
				if (used || this.mode() || this.storeCache || getState(sql, "self"))
					throw new Error("restore needs a new, unused object");
				storage.transactionSync(() => {
					setState(sql, "mode", "quarantine");
					setState(sql, "self", o.self);
				});
			}
			const key = this.env.BACKUP_HMAC_KEY;
			const m = await loadLatestCheckpoint(
				storage,
				this.env.BLOBS,
				{
					epoch: o.epoch,
					atOrBefore: o.upTo,
					hmacKey: key,
					schemaVersion: this.schemaVersion,
					accountId: this.env.ACCOUNT_ID,
				},
				() => wipe(storage),
			);
			if (!m) throw new Error(`no checkpoint for epoch ${o.epoch}`);
			const j = await applyJournal(storage, this.env.BLOBS, o.epoch, m.journalId, o.upTo, key);
			const report: RestoreReport = {
				sourceEpoch: o.epoch,
				checkpoint: m.journalId,
				applied: j.applied,
				changesAfter: (j.lastUploaded ?? new Date(m.createdAt)).toISOString(),
			};
			if (o.finalize === false) {
				setState(sql, "drill_done", 1);
				return report;
			}

			const store = this.store;
			// Hold every non-terminal submission: nothing restored is released automatically.
			const held = store
				.all<{ id: string }>(
					"SELECT id FROM outbox WHERE state IN ('queued', 'sending', 'unknown') ORDER BY id",
				)
				.map((r) => r.id);
			store.tx(() => {
				for (const id of held) {
					store.run("UPDATE outbox SET state = 'held' WHERE id = ?", id);
					store.change("EmailSubmission", id, "u");
				}
				// Invitations and replies not yet turned into submissions are intentions to send too.
				store.run(
					"UPDATE itip_message SET state = 'held', detail = 'held after restore' WHERE direction = 'out' AND state = 'pending'",
				);
				holdAll(
					store,
					new Set(this.allowedSenders().map((x) => x.toLowerCase())),
					Date.now(),
					"held after restore",
				);
			});
			// Activation lists again from here, whatever receipts reach this object in between.
			const scanStart = Date.now();
			const from = this.redriveFrom();
			const redriven = await this.redrive(from);
			let epoch = Date.now().toString(36);
			if (epoch === o.epoch) epoch += "r";
			store.tx(() => store.setMeta("epoch", epoch));
			store.takeTouched();
			store.takeExpedite();
			// The first checkpoint of the new epoch. Nothing else writes a quarantined object.
			const journalId = maxJournalId(sql);
			await writeCheckpoint(
				sql,
				this.env.BLOBS,
				{
					accountId: this.env.ACCOUNT_ID,
					epoch,
					schemaVersion: this.schemaVersion,
					journalId,
				},
				key,
			);
			storage.transactionSync(() => {
				sql.exec("DELETE FROM journal WHERE id <= ?", journalId);
				setState(sql, "shipped", journalId);
				setState(sql, "base_epoch", epoch);
				setState(sql, "redrive_from", Math.max(from, scanStart - REDRIVE_MARGIN_MS));
				// A replayed older journal may have carried WebAuthn rows; none is restored.
				sql.exec("DELETE FROM passkey");
				sql.exec("DELETE FROM webauthn_challenge");
			});
			store.enqueueJob("reindex", Date.now(), { after: 0 });
			// Only now may the restore be activated (see activate()).
			setState(sql, "finalized", 1);
			this.armAlarm();
			return { ...report, epoch, held, redriven };
		});
	}

	/** Where the restore's re-drive lists from: the newest restored receipt, less a margin. */
	private redriveFrom(): number {
		const newest =
			this.store.one<{ t: number | null }>("SELECT MAX(received_at) AS t FROM receipt")?.t ?? 0;
		return Math.max(0, newest - REDRIVE_MARGIN_MS);
	}

	// An R2 receipt written before a failed ledger commit can survive a
	// successful retry. Identical bytes do not prove a retry, so hold for
	// review instead of deleting either object or reviving mail automatically.
	private matchesDeletedDelivery(r: ReceiptRecord) {
		return (
			r.forwardTo === null &&
			this.store.one(
				`SELECT 1 AS found FROM receipt r JOIN tombstone t ON t.receipt_id = r.id
			 WHERE r.status = 'stored' AND r.received_at > ? AND r.received_at <= ?
			 AND r.mail_from = ? AND r.rcpt_to = ? AND r.source = ? AND r.auth_results IS ?
			 AND r.forward_to IS NULL AND r.size = ? AND r.sha256 = ?
			 AND t.type = 'Email' AND t.id = r.email_id LIMIT 1`,
				r.receivedAt,
				r.receivedAt + REDRIVE_MARGIN_MS,
				r.mailFrom,
				r.rcptTo,
				r.source,
				r.authResults,
				r.size,
				r.sha256,
			)
		);
	}

	/**
	 * Re-drives receipts in R2 that the restored state doesn't know at all: no ledger row and no
	 * tombstone. Receipt ids are ULIDs, so listing starts at `from` (a time).
	 */
	private async redrive(from: number): Promise<string[]> {
		const store = this.store;
		const startAfter = `receipt/${ulid(from).slice(0, 10)}`;
		const out: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.env.BLOBS.list({
				prefix: "receipt/",
				// R2 takes a cursor or startAfter, not both.
				...(cursor ? { cursor } : { startAfter }),
			});
			for (const obj of page.objects) {
				const id = /^receipt\/([0-9A-Z]{26})\.json$/.exec(obj.key)?.[1];
				if (!id) continue;
				const known =
					store.one("SELECT 1 AS x FROM receipt WHERE id = ?", id) ??
					store.one("SELECT 1 AS x FROM tombstone WHERE receipt_id = ?", id);
				if (known) continue;
				const record = (await (await this.env.BLOBS.get(receiptKey(id)))?.json()) as
					| ReceiptRecord
					| undefined;
				if (!record || record.accountId !== this.env.ACCOUNT_ID) continue;
				const raw = await this.env.BLOBS.get(rawKey(id));
				const bytes = raw && new Uint8Array(await raw.arrayBuffer());
				if (
					bytes &&
					record.receiptId === id &&
					record.rawKey === rawKey(id) &&
					bytes.length === record.size &&
					this.matchesDeletedDelivery(record) &&
					(await sha256Hex(bytes)) === record.sha256 &&
					!store.one("SELECT 1 AS x FROM receipt WHERE id = ?", id)
				) {
					store.tx(() => {
						this.insertReceipt(store, record);
						this.markFailed(id, DELETED_RETRY_HOLD);
					});
					continue;
				}
				this.writeReceipt(record);
				if (!bytes) {
					this.markFailed(id, "raw message missing at restore");
				} else {
					try {
						const hash = await contentHash(bytes);
						const parsed = parseInbound(bytes);
						this.ingestParsed(id, parsed, hash, loginAnchors(bytes, parsed));
					} catch (e) {
						if (!(e instanceof MailcoreError)) throw e;
						this.markFailed(id, e.message);
					}
				}
				out.push(id);
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		return out;
	}

	/**
	 * Rebuilds the search index after a restore, a batch per job (FTS isn't checkpointed). A failed
	 * R2 read is retried from the same row by a later job (`tries`); after REINDEX_TRIES, or for a
	 * blob that is gone, the email is skipped and counted in `reindex_skipped` (GET /admin/backup).
	 */
	private async reindex(after: number, tries = 0): Promise<void> {
		const store = this.store;
		const sql = this.ctx.storage.sql;
		const started = Date.now();
		const rows = store.all<{ r: number; id: string; blob_id: string }>(
			"SELECT rowid AS r, id, blob_id FROM email WHERE rowid > ? ORDER BY rowid LIMIT ?",
			after,
			REINDEX_BATCH,
		);
		const skip = (row: { blob_id: string }, why: string) => {
			console.error(`reindex: ${why}`, row.blob_id);
			setState(sql, "reindex_skipped", Number(getState(sql, "reindex_skipped") ?? 0) + 1);
		};
		let done = after;
		for (const row of rows) {
			// Bounded per job: the rest continues in the next one.
			if (Date.now() - started > REINDEX_BUDGET_MS) break;
			let bytes: Uint8Array | null;
			try {
				// readBlob resolves part blob ids (an imported email can name a part of another blob).
				bytes = await readBlob(this.env.BLOBS, row.blob_id);
			} catch (e) {
				if (tries + 1 < REINDEX_TRIES) {
					console.error("reindex: R2 read failed; retrying", row.blob_id, e);
					store.enqueueJob("reindex", Date.now() + REINDEX_RETRY_MS * (tries + 1), {
						after: done,
						tries: tries + 1,
					});
					return;
				}
				skip(row, `R2 read failed ${REINDEX_TRIES} times`);
				done = row.r;
				tries = 0;
				continue;
			}
			done = row.r;
			tries = 0;
			if (!bytes) {
				skip(row, "blob missing");
				continue;
			}
			try {
				const parsed = parseEmail(bytes);
				// The row may have been destroyed or replaced while R2 answered.
				store.tx(() => {
					if (
						store.one(
							"SELECT 1 AS x FROM email WHERE rowid = ? AND id = ? AND blob_id = ?",
							row.r,
							row.id,
							row.blob_id,
						)
					)
						indexEmail(store, row.r, parsed);
				});
			} catch (e) {
				skip(row, `unparseable: ${(e as Error).message}`);
			}
		}
		if (rows.length && (rows.length === REINDEX_BATCH || done !== rows.at(-1)?.r))
			store.enqueueJob("reindex", Date.now(), { after: done });
	}

	/** One-time local history scan. Preserve labels, importance, disposition and read state. */
	private async orderHistory(
		since: number,
		last: number,
		after: number,
		owned: () => boolean,
	): Promise<boolean> {
		const store = this.store;
		const batch = 32;
		const rows = store.all<{
			n: number;
			id: string;
			blob_id: string;
			subject: string | null;
			preview: string;
		}>(
			`
			SELECT e.rowid AS n,e.id,e.blob_id,e.subject,e.preview FROM email e
			LEFT JOIN triage t ON t.email_id=e.id
			WHERE e.rowid>? AND e.rowid<=? AND e.received_at>=?
			AND e.duplicate_of IS NULL AND (e.receipt_id IS NOT NULL OR e.imported_by='owner')
			AND coalesce(t.sensitive,0)=0 AND coalesce(t.reason,'')<>'delivery bounce'
			AND NOT EXISTS (SELECT 1 FROM order_evidence WHERE email_id=e.id)
			AND NOT EXISTS (SELECT 1 FROM email_keyword WHERE email_id=e.id AND keyword IN ('$junk','$draft'))
			AND NOT EXISTS (SELECT 1 FROM email_mailbox em JOIN mailbox m ON em.mailbox_id=m.id
				WHERE em.email_id=e.id AND m.role IN ('junk','drafts','sent'))
			ORDER BY e.rowid LIMIT ?`,
			after,
			last,
			since,
			batch,
		);
		const started = Date.now();
		let cursor = after;
		for (const row of rows) {
			if (cursor !== after && Date.now() - started > RETRIAGE_BUDGET_MS) break;
			cursor = row.n;
			if (
				!/order|ship|package|parcel|deliver|tracking|pick.?up|refund|return|arriv|in transit|cancel|delay|action|payment|attempt|reschedul|dispatch|on the way|confirmed|processing|running late/i.test(
					`${row.subject} ${row.preview}`,
				)
			)
				continue;
			const bytes = await readBlob(this.env.BLOBS, row.blob_id);
			if (!owned()) return false;
			if (!bytes || !store.one("SELECT 1 FROM email WHERE id=? AND blob_id=?", row.id, row.blob_id))
				continue;
			let parsed: ParsedEmail;
			try {
				parsed = parseEmail(bytes);
			} catch {
				continue;
			}
			const result = runTriage(
				store,
				parsed,
				this.allowedSenders(),
				[],
				[],
				this.env.PRIMARY_DOMAIN,
				row.id,
				undefined,
				bytes,
				"upgrade",
			);
			if (result.orderEvidence)
				store.tx(() => saveOrder(store, row.id, result.orderEvidence ?? null));
		}
		if (rows.length === batch || (rows.length && cursor !== rows.at(-1)?.n))
			store.tx(() =>
				store.enqueueJob("order-history", Date.now() + 1000, { since, last, after: cursor }),
			);
		this.broadcast();
		return true;
	}

	/**
	 * Enqueues a `retriage` job when `RULES_VERSION` is newer than the one last finished and Inbox
	 * has mail without a current triage row. If nothing is stale, records the version immediately.
	 */
	private maybeEnqueueRetriage(store: Store): boolean {
		if (Number(store.meta(TRIAGE_VERSION_META) ?? 0) >= RULES_VERSION) return false;
		if (
			store.one(
				"SELECT 1 AS x FROM job WHERE kind = 'retriage' AND state IN ('pending', 'running')",
			)
		)
			return false;
		const inbox = mailboxByRole(store, "inbox");
		const stale =
			inbox &&
			!!store.one(
				`SELECT 1 AS x FROM email_mailbox em
				 LEFT JOIN triage t ON t.email_id = em.email_id
				 WHERE em.mailbox_id = ? AND (t.email_id IS NULL OR t.rules_version < ?)
				 LIMIT 1`,
				inbox,
				RULES_VERSION,
			);
		if (!stale) {
			store.setMeta(TRIAGE_VERSION_META, String(RULES_VERSION));
			return false;
		}
		store.enqueueJob("retriage", Date.now(), {});
		return true;
	}

	/** Runs one step of triage model training / shadow promotion gate. */
	async trainTriage(payload: TrainPayload = {}): Promise<TrainRunResult> {
		this.requireLive();
		const res = runTriageTrain(this.store, this.allowedSenders(), this.env.PRIMARY_DOMAIN, payload);
		this.broadcast();
		this.armAlarm();
		return res;
	}

	/** Records a delivery lifecycle event (POST /admin/delivery-event) and notices bounces in Inbox. */
	async recordDeliveryEvent(event: DeliveryEventInput): Promise<{
		updated: boolean;
		submissionId: string | null;
		noticeEmailId: string | null;
	}> {
		this.requireLive();
		const generation = getState(this.ctx.storage.sql, "handoff_gen");
		const res = await applyDeliveryEvent(
			this.store,
			this.env.BLOBS,
			this.env.PRIMARY_DOMAIN,
			this.allowedSenders(),
			event,
			() => {
				this.requireLive();
				if (getState(this.ctx.storage.sql, "handoff_gen") !== generation)
					throw new Error("Account moved");
			},
		);
		if (res.updated) this.broadcast();
		return res;
	}

	private googleDeps(): GoogleSyncDeps {
		return {
			store: this.store,
			oauthRaw: this.env.GOOGLE_CALENDAR_OAUTH,
			oauthFor: (accountId) => this.googleOAuthFor(accountId),
			fetcher: (url, init) => fetch(url, init),
			addresses: this.allowedSenders(),
			tokenCache: this.googleTokenCache,
			tokenCaches: this.googleTokenCaches,
			owned: () => !this.mode(),
		};
	}

	/** The OAuth client with a connected account's refresh token, unsealed for one call. */
	private async googleOAuthFor(accountId: string): Promise<GoogleOAuthConfig | null> {
		const client = googleClient(this.env);
		const row = this.store.one<{ sealed: string }>(
			"SELECT sealed FROM cal_account_token WHERE account_id = ?",
			accountId,
		);
		if (!client || !row) return null;
		const refreshToken = await unsealUrl(this.env.GOOGLE_TOKEN_KEY, row.sealed);
		return refreshToken ? { ...client, refreshToken } : null;
	}

	/**
	 * Stores a Google account the admin page connected (GET /admin/google/callback). The refresh
	 * token is sealed with GOOGLE_TOKEN_KEY before it is written. Returns the account id.
	 */
	async connectGoogleAccount(email: string, refreshToken: string): Promise<string> {
		this.requireLive();
		const key = this.env.GOOGLE_TOKEN_KEY;
		if (!key) throw new Error("GOOGLE_TOKEN_KEY is not set");
		const sealed = await sealUrl(key, refreshToken);
		const id = saveAccount(this.store, email, sealed, Date.now());
		this.googleTokenCaches.delete(id);
		// Mirrors that stopped on a refused token start again.
		this.store.tx(() => {
			for (const m of this.store.all<{ collection_id: string }>(
				"SELECT collection_id FROM google_cal_sync WHERE account_id = ? AND mode != 'import-only'",
				id,
			))
				triggerGoogleResync(this.store, m.collection_id);
		});
		this.armAlarm();
		return id;
	}

	/** The calendars a connected account can see, for the admin page's picker. */
	async googleCalendarList(accountId: string): Promise<
		{
			id: string;
			name: string;
			primary: boolean;
			canWrite: boolean;
			color: string | null;
			collectionId: string | null;
		}[]
	> {
		const token = await googleTokenFor(this.googleDeps(), accountId);
		const res = await fetch(`${GOOGLE_CALENDAR_API}/users/me/calendarList?maxResults=250`, {
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
			},
			signal: AbortSignal.timeout(20_000),
		});
		if (!res.ok) throw new Error(`http-${res.status}`);
		const body = (await res.json()) as {
			items?: {
				id?: string;
				summary?: string;
				summaryOverride?: string;
				primary?: boolean;
				accessRole?: string;
				backgroundColor?: string;
			}[];
		};
		const mirrored = new Map(
			listGoogleSyncs(this.store)
				.filter((r) => r.googleCalendarId !== "primary" || r.accountId === accountId)
				.map((r) => [r.googleCalendarId, r.collectionId]),
		);
		return (body.items ?? [])
			.filter((c) => typeof c.id === "string" && c.id)
			.map((c) => ({
				id: c.id as string,
				name: c.summaryOverride || c.summary || (c.id as string),
				primary: c.primary === true,
				canWrite:
					(c.accessRole === "owner" || c.accessRole === "writer") &&
					!!this.store.one(
						"SELECT 1 FROM cal_account WHERE id=? AND google_can_write=1",
						accountId,
					),
				color: typeof c.backgroundColor === "string" ? c.backgroundColor : null,
				collectionId:
					mirrored.get(c.id as string) ?? (c.primary ? mirrored.get("primary") : null) ?? null,
			}));
	}

	/** Creates a calendar on this server (POST /admin/api/calendars). Null at the collection limit. */
	async createCalendar(name: string, color: string | null): Promise<string | null> {
		this.requireLive();
		const store = this.store;
		const id = store.tx(() =>
			new DavHandler(store, store.accountId).createServerCalendar(name, color),
		);
		if (id) this.broadcast();
		return id;
	}

	/** Renames or recolors a calendar collection (PUT /admin/api/calendars/:id). */
	async updateCalendar(
		id: string,
		patch: { name?: string; color?: string | null },
	): Promise<{ id: string; name: string; color: string | null } | null> {
		this.requireLive();
		const store = this.store;
		const updated = store.tx(() =>
			new DavHandler(store, store.accountId).updateServerCalendar(id, patch),
		);
		if (updated) this.broadcast();
		return updated;
	}

	/** Deletes a plain server calendar (DELETE /admin/api/calendars/:id). */
	async deleteCalendar(id: string): Promise<"deleted" | "notFound" | "managed" | "last"> {
		this.requireLive();
		const store = this.store;
		const status = store.tx(() => new DavHandler(store, store.accountId).deleteServerCalendar(id));
		if (status === "deleted") this.broadcast();
		return status;
	}

	async calendarConflictData(id: string): Promise<string | null> {
		return (
			this.store.one<{ local_ics: string | null }>(
				"SELECT local_ics FROM google_cal_conflict WHERE id=?",
				id,
			)?.local_ics ?? null
		);
	}

	async dismissCalendarConflict(id: string): Promise<void> {
		this.requireLive();
		this.store.tx(() => this.store.run("DELETE FROM google_cal_conflict WHERE id=?", id));
	}

	/** Everything the admin page's Calendar section shows (GET /admin/api/calendar). */
	async calendarAdmin(): Promise<{
		conflicts: {
			id: string;
			calendar: string;
			uid: string;
			at: number;
			edited: number;
		}[];
		calendars: SyncCalendar[];
		accounts: CalendarAccountView[];
		rules: SyncRuleView[];
		mirrors: GoogleCalendarSyncView[];
		feedsEnabled: boolean;
		calendarAlertMinutes: number | null;
		calendarAlertSettingId: string | null;
	}> {
		const alertObj = findObjects(this.store, "Setting", "key", ALERT_MINUTES_KEY)[0];
		return {
			conflicts: this.store.all(
				"SELECT id,collection_id AS calendar,uid,at,local_ics IS NOT NULL AS edited FROM google_cal_conflict ORDER BY at DESC LIMIT 25",
			),
			calendars: listSyncCalendars(this.store),
			accounts: listAccounts(this.store),
			rules: listRules(this.store),
			mirrors: listGoogleSyncs(this.store),
			feedsEnabled: !!this.env.FEED_URL_KEY,
			calendarAlertMinutes: alertMinutes(this.store),
			calendarAlertSettingId: typeof alertObj?.id === "string" ? alertObj.id : null,
		};
	}

	/** Lists configured Google Calendar syncs (GET /admin/api/state, /admin/api/google-calendar). */
	async googleCalendarSyncs(): Promise<GoogleCalendarSyncView[]> {
		return listGoogleSyncs(this.store);
	}

	/** Links or updates a Google Calendar sync and starts pulling right away. */
	async upsertGoogleCalendarSync(input: UpsertGoogleSyncInput): Promise<GoogleCalendarSyncView> {
		this.requireLive();
		const res = upsertGoogleSync(this.store, this.allowedSenders(), input);
		this.broadcast();
		this.armAlarm();
		return res;
	}

	/** Triggers a resync of an existing Google Calendar sync. */
	async resyncGoogleCalendar(
		collectionId: string,
		full = false,
	): Promise<GoogleCalendarSyncView | null> {
		this.requireLive();
		const res = triggerGoogleResync(this.store, collectionId, full);
		if (res) this.armAlarm();
		return res;
	}

	/** Unlinks a Google Calendar sync (local calendar & events remain intact). */
	async deleteGoogleCalendarSync(collectionId: string): Promise<boolean> {
		this.requireLive();
		return deleteGoogleSync(this.store, collectionId);
	}

	/** Everything the admin page's Mail section shows (GET /admin/api/mail). */
	async mailAdmin(): Promise<{
		sendAs: string[];
		sendAsSettingId: string | null;
		sendAsCustom: boolean;
		smtpRoutes: Record<string, string>;
		smtpRoutesSettingId: string | null;
		servers: SmtpServerView[];
		envServers: EnvSmtpServerView[];
		sealEnabled: boolean;
		sendEnabled: boolean;
		identities: {
			id: string;
			name: string;
			email: string;
			textSignature: string;
			htmlSignature: string;
		}[];
		vacation: VacationResponse;
		hybridSpam: boolean;
		hybridSpamSettingId: string | null;
		spamRetentionDays: number;
		spamRetentionSettingId: string | null;
		senderOverrides: Record<string, "alert" | "quiet">;
		senderOverridesSettingId: string | null;
		routingRules: RoutingRule[];
		routingRulesSettingId: string | null;
		unknownForwards: number;
		forwards: {
			emailId: string;
			ruleId: string;
			destination: string;
			at: number;
			subject: string | null;
			sender: string | null;
		}[];
	}> {
		const sendAsObj = findObjects(this.store, "Setting", "key", SEND_AS_KEY)[0];
		const routesObj = findObjects(this.store, "Setting", "key", SMTP_ROUTES_KEY)[0];
		const hybridObj = findObjects(this.store, "Setting", "key", HYBRID_KEY)[0];
		const retentionObj = findObjects(this.store, "Setting", "key", RETENTION_KEY)[0];
		const overridesObj = findObjects(this.store, "Setting", "key", SENDER_OVERRIDES_KEY)[0];
		const routingObj = findObjects(this.store, "Setting", "key", ROUTING_RULES_KEY)[0];
		const routes = smtpRoutes(this.store);
		const allowed = this.allowedSenders();
		ensureIdentities(this.store, allowed);
		const identities = this.store
			.all<{
				id: string;
				name: string;
				email: string;
				text_signature: string;
				html_signature: string;
			}>("SELECT id, name, email, text_signature, html_signature FROM identity ORDER BY rowid")
			.filter((row) => allowed.includes(row.email.toLowerCase()))
			.map((row) => ({
				id: row.id,
				name: row.name,
				email: row.email,
				textSignature: row.text_signature,
				htmlSignature: row.html_signature,
			}));
		const rawOverrides =
			overridesObj?.value &&
			typeof overridesObj.value === "object" &&
			!Array.isArray(overridesObj.value)
				? (overridesObj.value as Record<string, "alert" | "quiet">)
				: {};
		const forwards = this.unknownForwards();
		return {
			sendAs: sendAs(this.store, this.env.ALLOWED_SENDERS),
			sendAsSettingId: typeof sendAsObj?.id === "string" ? sendAsObj.id : null,
			sendAsCustom: !!sendAsObj,
			smtpRoutes: routes,
			smtpRoutesSettingId: typeof routesObj?.id === "string" ? routesObj.id : null,
			servers: listSmtpServers(this.store, routes),
			envServers: listEnvSmtpSecrets(this.env as unknown as Record<string, unknown>, routes),
			sealEnabled: !!this.env.MAIL_SMTP_KEY,
			sendEnabled: String(this.env.SEND_ENABLED) === "true",
			identities,
			vacation: getVacationResponse(this.store),
			hybridSpam: hybridEnabled(this.store),
			hybridSpamSettingId: typeof hybridObj?.id === "string" ? hybridObj.id : null,
			spamRetentionDays:
				typeof retentionObj?.value === "number" ? retentionObj.value : DEFAULT_RETENTION_DAYS,
			spamRetentionSettingId: typeof retentionObj?.id === "string" ? retentionObj.id : null,
			senderOverrides: rawOverrides,
			senderOverridesSettingId: typeof overridesObj?.id === "string" ? overridesObj.id : null,
			routingRules: routingRules(this.store),
			routingRulesSettingId: typeof routingObj?.id === "string" ? routingObj.id : null,
			unknownForwards: forwards.total,
			forwards: forwards.items,
		};
	}

	/** Creates an admin-managed SMTP server (POST /admin/api/smtp-servers). */
	async createSmtpServer(raw: Record<string, unknown>): Promise<SmtpServerView> {
		this.requireLive();
		return createSmtpServerRow(
			this.store,
			this.env.MAIL_SMTP_KEY,
			raw,
			smtpRoutes(this.store),
			Date.now(),
		);
	}

	/** Updates an admin-managed SMTP server (PUT /admin/api/smtp-servers/:id). */
	async updateSmtpServer(id: string, raw: Record<string, unknown>): Promise<SmtpServerView | null> {
		this.requireLive();
		return updateSmtpServerRow(
			this.store,
			this.env.MAIL_SMTP_KEY,
			id,
			raw,
			smtpRoutes(this.store),
			Date.now(),
		);
	}

	/** Deletes an unused admin-managed SMTP server (DELETE /admin/api/smtp-servers/:id). */
	async deleteSmtpServer(id: string): Promise<"notFound" | "inUse" | null> {
		this.requireLive();
		return deleteSmtpServerRow(this.store, id, smtpRoutes(this.store));
	}

	/** Verifies TLS + AUTH PLAIN against a saved or unsaved SMTP server without sending mail. */
	async testSmtpServer(
		raw: Record<string, unknown>,
		id?: string,
	): Promise<{
		ok: boolean;
		error: string | null;
		server: SmtpServerView | null;
	}> {
		this.requireLive();
		const routes = smtpRoutes(this.store);
		let route: SmtpRoute;
		let password: string;
		let recordId: string | null = null;

		const hasOverrides =
			raw.host !== undefined ||
			raw.port !== undefined ||
			raw.username !== undefined ||
			raw.password !== undefined;

		if (id && !hasOverrides) {
			const resolved = await resolveSmtpServer(this.store, this.env.MAIL_SMTP_KEY, id);
			if ("error" in resolved) {
				const existing = getSmtpServer(this.store, id, routes);
				if (existing) recordSmtpTest(this.store, id, false, resolved.error, Date.now());
				return {
					ok: false,
					error: resolved.error,
					server: getSmtpServer(this.store, id, routes),
				};
			}
			route = resolved.route;
			password = resolved.password;
			recordId = id;
		} else if (id) {
			const existing = getSmtpServer(this.store, id, routes);
			if (!existing) return { ok: false, error: "SMTP server not found", server: null };
			const checked = validateSmtpServerInput(
				{
					name: raw.name ?? existing.name,
					host: raw.host ?? existing.host,
					port: raw.port ?? existing.port,
					username: raw.username ?? existing.username,
					password: raw.password,
				},
				{ requireName: false, requirePassword: false },
			);
			if ("error" in checked) return { ok: false, error: checked.error, server: existing };
			if (checked.value.password) {
				password = checked.value.password;
			} else {
				if (checked.value.host !== existing.host) {
					return {
						ok: false,
						error: "password is required when changing host",
						server: existing,
					};
				}
				const resolved = await resolveSmtpServer(this.store, this.env.MAIL_SMTP_KEY, id);
				if ("error" in resolved) return { ok: false, error: resolved.error, server: existing };
				password = resolved.password;
			}
			route = {
				host: checked.value.host,
				port: checked.value.port,
				username: checked.value.username,
			};
			if (
				!checked.value.password &&
				route.host === existing.host &&
				route.port === existing.port &&
				route.username === existing.username
			) {
				recordId = id;
			}
		} else {
			const checked = validateSmtpServerInput(raw, {
				requireName: false,
				requirePassword: true,
			});
			if ("error" in checked) return { ok: false, error: checked.error, server: null };
			route = {
				host: checked.value.host,
				port: checked.value.port,
				username: checked.value.username,
			};
			password = checked.value.password as string;
		}

		const ehlo = new URL(this.env.PUBLIC_ORIGIN).hostname;
		let ok = false;
		let error: string | null = null;
		try {
			await smtpVerify(
				(host: string, port: number, secureTransport: "on" | "starttls") =>
					connect(
						{ hostname: host, port },
						{ secureTransport, allowHalfOpen: false },
					) as SmtpSocket,
				route,
				password,
				ehlo,
			);
			ok = true;
		} catch (e) {
			error = (e as Error).message || String(e);
		}
		if (recordId) recordSmtpTest(this.store, recordId, ok, error, Date.now());
		return {
			ok,
			error,
			server: id ? getSmtpServer(this.store, id, routes) : null,
		};
	}

	unknownForwards(): {
		total: number;
		items: {
			emailId: string;
			ruleId: string;
			destination: string;
			at: number;
			subject: string | null;
			sender: string | null;
		}[];
	} {
		const items = this.store.all<{
			emailId: string;
			ruleId: string;
			destination: string;
			at: number;
			subject: string | null;
			sender: string | null;
		}>(
			"SELECT d.email_id AS emailId,d.rule_id AS ruleId,d.destination,d.attempted_at AS at,substr(e.subject,1,250) AS subject,e.from_addr AS sender FROM route_delivery d JOIN email e ON e.id=d.email_id WHERE d.status='unknown' AND d.dismissed_at IS NULL ORDER BY d.attempted_at LIMIT 50",
		);
		const total =
			this.store.one<{ n: number }>(
				"SELECT count(*) AS n FROM route_delivery WHERE status='unknown' AND dismissed_at IS NULL",
			)?.n ?? 0;
		return { total, items };
	}

	async dismissForward(
		emailId: string,
		ruleId: string,
		destination: string,
		at: number,
	): Promise<void> {
		this.requireLive();
		// Keep the delivery key so a duplicate job cannot send it again.
		this.store.tx(() =>
			this.store.run(
				"UPDATE route_delivery SET dismissed_at=? WHERE email_id=? AND rule_id=? AND destination=? AND attempted_at=? AND status='unknown' AND dismissed_at IS NULL",
				Date.now(),
				emailId,
				ruleId,
				destination,
				at,
			),
		);
	}

	async dismissAllForwards(): Promise<{ dismissed: number }> {
		this.requireLive();
		const dismissed = this.store.tx(() => {
			const rows = this.store.all<{ n: number }>(
				"UPDATE route_delivery SET dismissed_at=? WHERE status='unknown' AND dismissed_at IS NULL RETURNING 1 AS n",
				Date.now(),
			);
			return rows.length;
		});
		return { dismissed };
	}

	/** Everything the admin page's Mail > Sorting tab shows (GET /admin/api/sorting). */
	async sortingAdmin(): Promise<{
		settingId: string | null;
		settingState: string;
		splits: SplitDef[];
		splitsVersion: string;
		aiAvailable: boolean;
		hostedSettingId: string | null;
		starterVersion: number;
		presets: SplitDef[];
		aiEnabled: boolean;
		privateDomains: string[];
		digestHourUtc: number;
		digestHourSettingId: string | null;
		unknownForwards: number;
		forwards: {
			emailId: string;
			ruleId: string;
			destination: string;
			at: number;
			subject: string | null;
			sender: string | null;
		}[];
		model: string;
		aiStatus: ReturnType<typeof decisionStatus>;
		dailyBudgetUsed: number;
		dailyBudgetLimit: null;
		aiBudgetPaused: boolean;
		recent: ClassificationLogEntry[];
	}> {
		const setting = findObjects(this.store, "Setting", "key", SERVER_SPLITS_KEY)[0];
		const digestObj = findObjects(this.store, "Setting", "key", MARKETING_DIGEST_HOUR_KEY)[0];
		const splits = activeSplits(this.store);
		const fwd = this.unknownForwards();
		return {
			settingId: typeof setting?.id === "string" ? setting.id : null,
			settingState: this.store.state("Setting"),
			splits,
			splitsVersion: splitsVersion(splits),
			aiEnabled: this.aiEnabled(),
			aiAvailable: hostedProcessingAvailable(this.env),
			hostedSettingId:
				(findObjects(this.store, "Setting", "key", HOSTED_PROCESSING_KEY)[0]?.id as
					| string
					| undefined) ?? null,
			starterVersion: STARTER_VERSION,
			presets: starterPresets(),
			privateDomains: [...collectPrivateDomains(this.store)].sort(),
			digestHourUtc:
				typeof digestObj?.value === "number" ? digestObj.value : DEFAULT_DIGEST_HOUR_UTC,
			digestHourSettingId: typeof digestObj?.id === "string" ? digestObj.id : null,
			forwards: fwd.items,
			unknownForwards: fwd.total,
			model: this.env.TRIAGE_AI_MODEL?.trim() || DEFAULT_TRIAGE_AI_MODEL,
			aiStatus: decisionStatus(this.store),
			dailyBudgetUsed: dailyAiBudgetUsed(this.store),
			dailyBudgetLimit: null,
			aiBudgetPaused: gatewayPaused(this.store),
			recent: recentClassifications(this.store, 40),
		};
	}

	/** Starts a re-triage job over Inbox mail by hand (POST /admin/triage/retriage). */
	async startRetriage(
		force = true,
		contextual = false,
	): Promise<{ queued: boolean; rulesVersion: number }> {
		this.requireLive();
		const store = this.store;
		const queued = store.tx(() => {
			if (
				store.one(
					"SELECT 1 AS x FROM job WHERE kind = 'retriage' AND state IN ('pending', 'running')",
				)
			)
				return false;
			store.enqueueJob("retriage", Date.now(), {
				cutoff: inboxCutoff(store),
				routeNewsletters: false,
				...(force ? { force: true } : {}),
				...(contextual ? { contextual: true } : {}),
			});
			return true;
		});
		if (queued) this.armAlarm();
		return { queued, rulesVersion: RULES_VERSION };
	}

	/**
	 * Re-runs triage in batches over Inbox mail, newest first, for mail with no triage row or an
	 * older rules version (or every Inbox message when `force` is set). Re-enqueues itself until
	 * done, then records `RULES_VERSION` in meta.
	 */
	private async retriage(payload: {
		routeNewsletters?: boolean;
		cutoff?: number;
		beforeAt?: number;
		beforeId?: string;
		force?: boolean;
		contextual?: boolean;
	}): Promise<void> {
		const store = this.store;
		const inbox = mailboxByRole(store, "inbox");
		const force = payload.force === true;
		const cutoff = payload.cutoff ?? inboxCutoff(store);
		const contextual = payload.contextual === true && this.aiEnabled();
		if (!inbox) {
			store.tx(() => store.setMeta(TRIAGE_VERSION_META, String(RULES_VERSION)));
			return;
		}
		const beforeAt = typeof payload.beforeAt === "number" ? payload.beforeAt : null;
		const beforeId = typeof payload.beforeId === "string" ? payload.beforeId : null;
		const rows = store.all<{
			id: string;
			blob_id: string;
			received_at: number;
			rcpt_to: string | null;
		}>(
			`SELECT e.id, e.blob_id, e.received_at, r.rcpt_to
			 FROM email_mailbox em
			 JOIN email e ON e.id = em.email_id
			 LEFT JOIN triage t ON t.email_id = e.id
			 LEFT JOIN receipt r ON r.id = e.receipt_id
			 WHERE em.mailbox_id = ? AND e.rowid <= ? AND ${ACTIVE_INBOX}
			   ${force ? "" : "AND (t.email_id IS NULL OR t.rules_version < ?)"}
			   AND (? IS NULL OR e.received_at < ? OR (e.received_at = ? AND e.id < ?))
			 ORDER BY e.received_at DESC, e.id DESC
			 LIMIT ?`,
			...(force ? [inbox, cutoff] : [inbox, cutoff, RULES_VERSION]),
			beforeAt,
			beforeAt,
			beforeAt,
			beforeId,
			RETRIAGE_BATCH,
		);
		const started = Date.now();
		const own = this.allowedSenders();
		let last: { received_at: number; id: string } | null = null;
		for (const row of rows) {
			if (this.mode()) return;
			if (Date.now() - started > RETRIAGE_BUDGET_MS) break;
			last = row;
			const bytes = await readBlob(this.env.BLOBS, row.blob_id).catch(() => null);
			if (this.mode()) return;
			if (!bytes) {
				console.error("retriage: blob missing", row.blob_id);
				continue;
			}
			let parsed: ParsedEmail;
			try {
				parsed = parseEmail(bytes);
			} catch (e) {
				console.error("retriage: unparseable", row.blob_id, e);
				continue;
			}
			store.tx(() => {
				if (!inboxCandidate(store, row.id)) return;
				const t = runTriage(
					store,
					parsed,
					own,
					[],
					row.rcpt_to ? [row.rcpt_to] : [],
					this.env.PRIMARY_DOMAIN,
					row.id,
					undefined,
					bytes,
					force || contextual || payload.routeNewsletters ? "sort" : "upgrade",
				);
				upsertTriage(store, row.id, t);
				if (contextual && enableImportedContext(store, row.id)) store.change("Email", row.id, "u");
				if (
					payload.routeNewsletters &&
					t.category === "newsletter" &&
					(!contextual || !t.needsContextual || t.rollupOnly) &&
					t.reason !== "corrected"
				)
					applyPostTriageNewsletterRouting(store, row.id, t, own, {});
				if (contextual && t.needsContextual) {
					store.enqueueJob("triage-classify", Date.now(), {
						emailId: row.id,
						rollupOnly: !!t.rollupOnly,
						routeNewsletters: payload.routeNewsletters === true,
						inboxOnly: true,
						retriage: true,
					} satisfies TriageClassifyPayload);
				}
			});
		}
		const more = last !== null && (rows.length === RETRIAGE_BATCH || last !== rows.at(-1));
		if (more && last) {
			store.enqueueJob("retriage", Date.now(), {
				beforeAt: last.received_at,
				beforeId: last.id,
				routeNewsletters: payload.routeNewsletters === true,
				cutoff,
				...(force ? { force: true } : {}),
				...(contextual ? { contextual: true } : {}),
			});
		} else {
			store.tx(() => store.setMeta(TRIAGE_VERSION_META, String(RULES_VERSION)));
		}
	}

	// One coordinator per original writer. On a restart the directory change
	// and target activation ID are authoritative, not a previous RPC response.
	private switchingWriter = false;
	async finishSwitch(change: string, grants: string[], abortBy?: string) {
		if (!household(this.base) || this.switchingWriter) throw new Error("Restore in progress");
		this.switchingWriter = true;
		try {
			const d = directory(this.base);
			const pending = await d.transition();
			const self = objectName(this.env);
			if (
				!pending ||
				pending.id !== change ||
				pending.action.op !== "activate" ||
				pending.action.account !== this.env.ACCOUNT_ID ||
				!accountStub(this.env).id.equals(this.ctx.id)
			)
				throw new Error("No pending restore");
			const name = pending.action.target;
			const next = namedStub(this.env, name);
			if (abortBy || pending.abortBy) {
				if (abortBy) await d.cancelling(change, abortBy);
				const status = await next.backupStatus();
				// An activation can commit before its RPC reply arrives. Never roll
				// back a writer that may have already accepted new writes.
				if (!status.mode && status.activation_id === change) {
					await d.switched(change);
					return { activated: true, epoch: status.epoch };
				}
				if (
					status.mode !== "quarantine" &&
					!(
						status.mode === "fenced" &&
						status.fenced_to === self &&
						status.prior_mode === "quarantine"
					)
				)
					throw new Error("Unexpected restore target");
				let report: FenceResult = { sending: [], handedOver: [] };
				if (this.mode()) {
					if (this.mode() !== "fenced" || getState(this.ctx.storage.sql, "fenced_to") !== name)
						throw new Error("Unexpected original writer");
					report = await this.unfence(self, true);
				}
				await d.cancelled(change);
				return {
					cancelled: true,
					inTransport: report.sending,
					handedOver: report.handedOver,
				};
			}
			const { sending, handedOver } = await this.fence(name);
			const result = await next.activate(grants, change);
			await d.switched(change);
			return { result, inTransport: sending, handedOver };
		} finally {
			this.switchingWriter = false;
		}
	}

	async pendingDeliveries(self: string, after: string) {
		const sql = this.ctx.storage.sql;
		if (
			this.mode() !== "fenced" ||
			getState(sql, "prior_mode") !== "quarantine" ||
			getState(sql, "fenced_to") !== self
		)
			throw new Error("The target is not returning deliveries");
		return this.store.all<Omit<ReceiptRecord, "rawKey" | "accountId"> & { forward: string | null }>(
			"SELECT id AS receiptId, received_at AS receivedAt, mail_from AS mailFrom, rcpt_to AS rcptTo, source, size, sha256, auth_results AS authResults, forward_to AS forwardTo, forward_state AS forward FROM receipt WHERE status='received' AND id>? ORDER BY id LIMIT 100",
			after,
		);
	}
	private async returnDeliveries(target: string, self: string) {
		let after = "";
		const store = this.store;
		for (;;) {
			const page = await namedStub(this.env, target).pendingDeliveries(self, after);
			if (!page.length) return;
			store.tx(() => {
				for (const r of page) {
					after = r.receiptId;
					if (store.one("SELECT 1 AS x FROM tombstone WHERE receipt_id=?", after)) continue;
					this.insertReceipt(store, {
						...r,
						accountId: this.env.ACCOUNT_ID,
						rawKey: rawKey(after),
					});
					if (r.forward === "accepted" || r.forward === "failed")
						this.applyForward(store, after, r.forward);
				}
			});
			if (page.length < 100) return;
		}
	}

	/** Throws unless activate() would succeed; checked before the live object is fenced. */
	async checkActivatable(): Promise<void> {
		if (this.mode() !== "quarantine")
			throw new Error("only a quarantined restore can be activated");
		// A state-only restore (finalize: false) or one that failed partway hasn't held sends,
		// re-driven mail or started a new epoch, so it must never take traffic.
		if (getState(this.ctx.storage.sql, "finalized") !== "1")
			throw new Error("only a finalized restore can be activated");
	}

	/**
	 * Ends quarantine: jobs, backups and the watchdog run here once routing points at it.
	 * `liveGrants`, the OAuth grants that exist now, removes PushDevices of other grants first.
	 */
	async activate(
		liveGrants?: string[],
		change?: string,
	): Promise<{ epoch: string; redriven: string[] }> {
		if (change && !this.mode() && getState(this.ctx.storage.sql, "activation_id") === change)
			return { epoch: this.store.epoch(), redriven: [] };
		await this.checkActivatable();
		const store = this.store;
		const sql = this.ctx.storage.sql;
		const generation = getState(sql, "handoff_gen") ?? "0";
		// The predecessor is fenced by now (routes.ts), so this pass sees every receipt it
		// accepted after finalize; later ones are handed over (recordReceipt()). It lists from the
		// boundary finalize recorded: receipts handed over since don't move it.
		// A target finalized by a release that didn't record the boundary lists every receipt: slow
		// but complete, where the newest receipt here may be one handed over after finalize.
		const redriven = await this.redrive(Number(getState(sql, "redrive_from") ?? 0));
		// A rollback (fence, unfence) while the re-drive ran: this object must not go live. From
		// here to the end nothing awaits, so the check and the switch are one step.
		if (this.mode() !== "quarantine" || (getState(sql, "handoff_gen") ?? "0") !== generation)
			throw new Error("the restore was fenced or rolled back during activation; not activated");
		// Alerts for re-driven mail are stale by now.
		store.run("DELETE FROM job WHERE kind = 'alert' AND state = 'pending'");
		// With the grants that exist now: PushDevices restored for a grant revoked since go before
		// any push, with no grace period (the restored rows are old, not just written).
		if (liveGrants) destroyOrphanDevices(store, new Set(liveGrants), Date.now());
		// Calendar rows restored from before migration 27 (which saw an empty table here) get
		// their bounds recomputed, unless a restored job is already on it.
		const staleBounds = store.one(
			`SELECT 1 AS x FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
			WHERE c.kind = 'calendar' AND o.bounds_v < ? LIMIT 1`,
			BOUNDS_VERSION,
		);
		const rebuilding = store.one(
			"SELECT 1 AS x FROM job WHERE kind = 'davbounds' AND state IN ('pending', 'running') LIMIT 1",
		);
		if (staleBounds && !rebuilding) setState(sql, "dav_bounds_pending", "1");
		// And those of every grant revoked here, including revocations the predecessor handed over
		// when it was fenced (acceptHandoffState()).
		this.dropRevokedDevices();
		if (change) setState(sql, "activation_id", change);
		setState(sql, "mode", null);
		// A new generation: a rollback recorded before (unfenced_gen) no longer answers /unfence.
		this.nextHandoff();
		setState(sql, "unfenced_gen", null);
		setState(sql, "unfence_sending", null);
		this.bootstrap();
		this.armAlarm();
		return { epoch: store.epoch(), redriven };
	}

	/** Destroys the PushDevices of every grant revoked here. */
	private dropRevokedDevices(): void {
		const store = this.store;
		for (const { g } of store.all<{ g: string }>("SELECT grant_id AS g FROM revoked_grant"))
			destroyGrantDevices(store, g);
		this.broadcast();
	}

	/** Backup bookkeeping and per-table digests, for the admin endpoint and drills. */
	async backupStatus(digest = false): Promise<BackupStatus> {
		const sql = this.ctx.storage.sql;
		const state = Object.fromEntries(
			sql
				.exec<{ key: string; value: string }>("SELECT key, value FROM backup_state")
				.toArray()
				.map((r) => [r.key, r.value]),
		);
		const pending =
			sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM journal").toArray()[0]?.n ?? 0;
		return {
			...state,
			epoch:
				this.mode() === "replica"
					? (state.epoch ?? null)
					: (sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").toArray()[0]
							?.value ?? null),
			pendingJournalRows: pending,
			databaseSize: sql.databaseSize,
			...(digest ? { digest: tableDigest(sql) } : {}),
		};
	}
}

/** Correspondents from accepted submissions (migration 26). Replays alike on the same rows. */
const BACKFILL_CORRESPONDENTS = `INSERT OR IGNORE INTO correspondent (address, first_at, last_at)
	SELECT lower(r.rcpt), MIN(COALESCE(o.released_at, r.updated_at)), MAX(COALESCE(o.released_at, r.updated_at))
	FROM recipient_status r JOIN outbox o ON o.id = r.submission_id
	WHERE o.state = 'accepted' GROUP BY lower(r.rcpt)`;

const IMPORTED_BY_BACKFILLED_META = "imported_by_backfilled";

/**
 * Sets `email.imported_by` on receipt-less emails made before migration 37 from the actor of their
 * Email create in the change log (kept CHANGES_KEEP_MS), skipping drafts. An email whose
 * `authResult` this changes (an owner import with Gmail's field on top) gets an Email change.
 * Inside a transaction.
 */
export function backfillImportedBy(store: Store): void {
	const rows = store.all<{ id: string; actor: string }>(
		`SELECT c.id, c.actor FROM changes c JOIN email e ON e.id = c.id
		 WHERE c.type = 'Email' AND c.op = 'c' AND c.actor IS NOT NULL
		   AND e.receipt_id IS NULL AND e.imported_by IS NULL
		   AND NOT EXISTS (SELECT 1 FROM email_keyword k WHERE k.email_id = e.id AND k.keyword = '$draft')
		 ORDER BY c.seq`,
	);
	for (const { id, actor } of rows) {
		store.run("UPDATE email SET imported_by = ? WHERE id = ?", actor, id);
		if (actor !== "owner") continue;
		const row = store.one<{ parsed: string }>("SELECT parsed FROM email WHERE id = ?", id);
		try {
			const parsed = JSON.parse(row?.parsed ?? "null") as ParsedEmail | null;
			if (parsed && importedAuthResults(parsed)) store.change("Email", id, "u");
		} catch {
			// A malformed legacy parse has no authResult either way.
		}
	}
}

/**
 * Rebuilds `correspondent` from its sources: recipients of accepted submissions, and recipients of
 * Sent mail from an owner address that no agent or device imported (`sentRecipients`; owner
 * imports and the server's Sent copies). Rows no source justifies are deleted; the rest get the
 * sources' earliest and latest times. Inside a transaction.
 */
export function rebuildCorrespondents(store: Store, allowedSenders: string[]): void {
	const want = new Map<string, { first: number; last: number }>();
	const add = (address: string, first: number, last: number) => {
		const cur = want.get(address);
		if (!cur) want.set(address, { first, last });
		else {
			cur.first = Math.min(cur.first, first);
			cur.last = Math.max(cur.last, last);
		}
	};
	for (const r of store.all<{ address: string; first: number; last: number }>(
		`SELECT lower(r.rcpt) AS address, MIN(COALESCE(o.released_at, r.updated_at)) AS first,
			MAX(COALESCE(o.released_at, r.updated_at)) AS last
		 FROM recipient_status r JOIN outbox o ON o.id = r.submission_id
		 WHERE o.state = 'accepted' GROUP BY lower(r.rcpt)`,
	))
		add(r.address, r.first, r.last);
	const sentId = mailboxByRole(store, "sent");
	if (sentId) {
		const ownSet = ownAddresses(store, allowedSenders);
		for (const row of store.all<{ received_at: number; parsed: string }>(
			`SELECT e.received_at, e.parsed FROM email e
			 JOIN email_mailbox m ON m.email_id = e.id
			 WHERE m.mailbox_id = ? AND e.receipt_id IS NULL
			   AND (e.imported_by IS NULL OR e.imported_by = 'owner')`,
			sentId,
		)) {
			try {
				const parsed = JSON.parse(row.parsed) as ParsedEmail;
				for (const a of sentRecipients(parsed, ownSet)) add(a, row.received_at, row.received_at);
			} catch {
				// Skip malformed legacy rows.
			}
		}
	}
	for (const r of store.all<{
		address: string;
		first_at: number;
		last_at: number;
	}>("SELECT address, first_at, last_at FROM correspondent")) {
		const w = want.get(r.address);
		if (!w) store.run("DELETE FROM correspondent WHERE address = ?", r.address);
		else if (w.first === r.first_at && w.last === r.last_at) want.delete(r.address);
	}
	for (const [address, { first, last }] of want)
		store.run(
			`INSERT INTO correspondent (address, first_at, last_at) VALUES (?, ?, ?)
			 ON CONFLICT (address) DO UPDATE SET first_at = excluded.first_at, last_at = excluded.last_at`,
			address,
			first,
			last,
		);
}

/** Meta key holding a shadow-forward outcome that arrived before its receipt. */
function earlyForwardKey(receiptId: string): string {
	return `forward_outcome:${receiptId}`;
}

function backoff(attempts: number): number {
	return Math.min(60 * 60_000, 30_000 * 2 ** attempts);
}

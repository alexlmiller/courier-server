// SPDX-License-Identifier: AGPL-3.0-only
// Runs a JMAP Request inside the AccountDO (RFC 8620 section 3.3).

import type { Store } from "../account/store";
import { triageScopes } from "../account/triage-agents";
import { MAX_SNOOZE_MINUTES, snoozeEventAlert } from "../push/event";
import { trackingEventMethods, trackingEventQuery } from "../tracking";
import {
	activeSplits,
	dailyAiBudgetUsed,
	generateMarketingDigest,
	MARKETING_DIGEST,
	previewSplits,
	REPLY_OWED,
	recentClassifications,
	type SplitDef,
	STARTER_VERSION,
	splitsVersion,
	starterPresets,
	TRIAGE_CORRECTION,
	TRIAGE_SUGGESTION,
	triageReportMethods,
	validateSplits,
} from "../triage";
import { inboxCutoff } from "../triage/inbox";
import { reviewAnswer, reviewQueue } from "../triage/review";
import { RULES_VERSION } from "../triage/rules";
import { decisionStatus, gatewayPaused } from "../triage/workers-ai";
import * as audit from "./audit";
import { calendarAccountMethods, syncRuleMethods } from "./calendar-sync";
import { collaborationGet, collaborationSet } from "./collaboration";
import { PUSH_DEVICE, scopedPushDevice } from "./devices";
import { CALENDAR_FEED } from "./feeds";
import {
	deleteGoogleSync,
	listGoogleSyncs,
	triggerGoogleResync,
	type UpsertGoogleSyncInput,
	upsertGoogleSync,
} from "./google-calendar";
import { inboxSplitGet } from "./inbox-splits";
import * as mail from "./mail";
import * as notes from "./notes";
import { methodsFor, type TypeDef } from "./objects";
import {
	type Args,
	CAP_ACTIVITY,
	CAP_APNS,
	CAP_AUDIT,
	CAP_CALENDAR,
	CAP_COLLABORATION,
	CAP_CORE,
	CAP_FACTS,
	CAP_MAIL,
	CAP_OUTBOUND,
	CAP_SETTINGS,
	CAP_SNOOZE,
	CAP_SPAM,
	CAP_SUBMISSION,
	CAP_THREAD_NOTES,
	CAP_TRACKING,
	CAP_TRIAGE,
	CAP_UNSUBSCRIBE,
	CAP_VACATION,
	CORE_LIMITS,
	type Invocation,
	MethodError,
	own,
	RequestError,
	requireAccount,
	resolveReferences,
	setOwn,
} from "./protocol";
import { SETTING } from "./settings";
import { SNOOZE } from "./snooze";
import { SPAM_RULE } from "./spam";
import * as sub from "./submission";
import { unsubscribe } from "./unsubscribe";
import { vacationGet, vacationSet } from "./vacation";

type Handler = (ctx: sub.SubmissionContext, args: Args) => Args | Promise<Args>;

interface MethodDef {
	capability: string;
	handler: Handler;
}

const METHODS: Record<string, MethodDef> = {
	// Answered in runRequest: it names no account (RFC 8620 section 4).
	"Core/echo": { capability: CAP_CORE, handler: (_ctx, args) => args },
	"Mailbox/get": { capability: CAP_MAIL, handler: mail.mailboxGet },
	"Mailbox/changes": { capability: CAP_MAIL, handler: mail.mailboxChanges },
	"Mailbox/query": { capability: CAP_MAIL, handler: mail.mailboxQuery },
	"Mailbox/queryChanges": {
		capability: CAP_MAIL,
		handler: mail.emailQueryChanges,
	},
	"Mailbox/set": { capability: CAP_MAIL, handler: mail.mailboxSet },
	"Thread/get": { capability: CAP_MAIL, handler: mail.threadGet },
	"Thread/changes": { capability: CAP_MAIL, handler: mail.threadChanges },
	"Email/get": { capability: CAP_MAIL, handler: mail.emailGet },
	"Email/changes": { capability: CAP_MAIL, handler: mail.emailChanges },
	"Email/query": { capability: CAP_MAIL, handler: mail.emailQuery },
	"Email/queryChanges": {
		capability: CAP_MAIL,
		handler: mail.emailQueryChanges,
	},
	"Email/set": { capability: CAP_MAIL, handler: mail.emailSet },
	"Email/unsubscribe": { capability: CAP_UNSUBSCRIBE, handler: unsubscribe },
	"Email/import": { capability: CAP_MAIL, handler: mail.emailImport },
	"Email/parse": { capability: CAP_MAIL, handler: mail.emailParse },
	"SearchSnippet/get": { capability: CAP_MAIL, handler: mail.searchSnippetGet },
	"Sender/get": { capability: CAP_OUTBOUND, handler: sub.senderGet },
	"Identity/get": { capability: CAP_SUBMISSION, handler: sub.identityGet },
	"Identity/changes": {
		capability: CAP_SUBMISSION,
		handler: sub.identityChanges,
	},
	"Identity/set": { capability: CAP_SUBMISSION, handler: sub.identitySet },
	"EmailSubmission/get": {
		capability: CAP_SUBMISSION,
		handler: sub.submissionGet,
	},
	"EmailSubmission/changes": {
		capability: CAP_SUBMISSION,
		handler: sub.submissionChanges,
	},
	// Handled in runRequest: it can add an implicit Email/set response.
	"EmailSubmission/set": {
		capability: CAP_SUBMISSION,
		handler: async (ctx, args) => (await sub.submissionSet(ctx, args)).response,
	},
	"EmailSubmission/query": {
		capability: CAP_SUBMISSION,
		handler: sub.submissionQuery,
	},
	"EmailSubmission/queryChanges": {
		capability: CAP_SUBMISSION,
		handler: mail.emailQueryChanges,
	},
	"VacationResponse/get": { capability: CAP_VACATION, handler: vacationGet },
	"VacationResponse/set": { capability: CAP_VACATION, handler: vacationSet },
	"Collaboration/get": {
		capability: CAP_COLLABORATION,
		handler: collaborationGet,
	},
	"Collaboration/set": {
		capability: CAP_COLLABORATION,
		handler: collaborationSet,
	},
	"ThreadNote/get": { capability: CAP_THREAD_NOTES, handler: notes.noteGet },
	"ThreadNote/changes": {
		capability: CAP_THREAD_NOTES,
		handler: notes.noteChanges,
	},
	"ThreadNote/query": {
		capability: CAP_THREAD_NOTES,
		handler: notes.noteQuery,
	},
	"ThreadNote/queryChanges": {
		capability: CAP_THREAD_NOTES,
		handler: notes.noteQueryChanges,
	},
	"ThreadNote/set": { capability: CAP_THREAD_NOTES, handler: notes.noteSet },
	"AuditEntry/get": { capability: CAP_AUDIT, handler: audit.auditGet },
	"AuditEntry/changes": { capability: CAP_AUDIT, handler: audit.auditChanges },
	"AuditEntry/query": { capability: CAP_AUDIT, handler: audit.auditQuery },
	"AuditEntry/queryChanges": {
		capability: CAP_AUDIT,
		handler: notes.noteQueryChanges,
	},
	...objectMethods(SETTING, CAP_SETTINGS),
	...objectMethods(SNOOZE, CAP_SNOOZE),
	...objectMethods(CALENDAR_FEED, CAP_CALENDAR),
	"CalendarSyncRule/get": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return syncRuleMethods.get(ctx);
		},
	},
	"CalendarSyncRule/set": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return syncRuleMethods.set(ctx, args);
		},
	},
	"CalendarSyncRule/preview": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return syncRuleMethods.preview(ctx, args);
		},
	},
	"CalendarAccount/get": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return calendarAccountMethods.get(ctx);
		},
	},
	"CalendarAccount/set": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return calendarAccountMethods.set(ctx, args);
		},
	},
	"GoogleCalendarSync/get": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return {
				accountId: ctx.store.accountId,
				list: listGoogleSyncs(ctx.store),
			};
		},
	},
	"GoogleCalendarSync/set": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			if (ctx.store.actor?.startsWith("agent:")) {
				throw new MethodError("forbidden", "agents can't change Google Calendar sync");
			}
			const created: Record<string, unknown> = {};
			const notCreated: Record<string, unknown> = {};
			const updated: Record<string, unknown> = {};
			const notUpdated: Record<string, unknown> = {};
			const destroyed: string[] = [];
			const notDestroyed: Record<string, unknown> = {};
			if (args.create && typeof args.create === "object") {
				for (const [cid, spec] of Object.entries(args.create as Record<string, Args>)) {
					try {
						created[cid] = upsertGoogleSync(
							ctx.store,
							ctx.allowedSenders,
							spec as unknown as UpsertGoogleSyncInput,
						);
						ctx.scheduled?.();
					} catch (e) {
						notCreated[cid] = {
							type: "invalidProperties",
							description: (e as Error).message,
						};
					}
				}
			}
			if (args.update && typeof args.update === "object") {
				for (const [id, patch] of Object.entries(args.update as Record<string, Args>)) {
					if (patch.resync === true || patch.fullResync === true) {
						const res = triggerGoogleResync(ctx.store, id, patch.fullResync === true);
						if (res) {
							updated[id] = res;
							ctx.scheduled?.();
						} else {
							notUpdated[id] = { type: "notFound" };
						}
					} else {
						notUpdated[id] = {
							type: "invalidProperties",
							description: "use resync or fullResync",
						};
					}
				}
			}
			if (Array.isArray(args.destroy)) {
				for (const id of args.destroy as string[]) {
					if (deleteGoogleSync(ctx.store, id)) destroyed.push(id);
					else notDestroyed[id] = { type: "notFound" };
				}
			}
			return {
				accountId: ctx.store.accountId,
				created,
				updated,
				destroyed,
				...(Object.keys(notCreated).length ? { notCreated } : {}),
				...(Object.keys(notUpdated).length ? { notUpdated } : {}),
				...(Object.keys(notDestroyed).length ? { notDestroyed } : {}),
			};
		},
	},
	...objectMethods(PUSH_DEVICE, CAP_APNS),
	...objectMethods(REPLY_OWED, CAP_TRIAGE),
	...objectMethods(TRIAGE_CORRECTION, CAP_TRIAGE),
	...objectMethods(TRIAGE_SUGGESTION, CAP_TRIAGE),
	"TriageReport/get": {
		capability: CAP_TRIAGE,
		handler: triageReportMethods.get,
	},
	"TriageReport/changes": {
		capability: CAP_TRIAGE,
		handler: triageReportMethods.changes,
	},
	"TriageReport/query": {
		capability: CAP_TRIAGE,
		handler: triageReportMethods.query,
	},
	"TriageReport/queryChanges": {
		capability: CAP_TRIAGE,
		handler: triageReportMethods.queryChanges,
	},
	...objectMethods(MARKETING_DIGEST, CAP_TRIAGE),
	"MarketingDigest/generate": {
		capability: CAP_TRIAGE,
		handler: async (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			const windowHours =
				typeof args.windowHours === "number" && Number.isFinite(args.windowHours)
					? args.windowHours
					: 24;
			const digest = await generateMarketingDigest(
				ctx.store,
				ctx.contextualAIEnabled ? ctx.ai : undefined,
				ctx.allowedSenders,
				{
					windowHours,
				},
			);
			return {
				accountId: ctx.store.accountId,
				state: ctx.store.state("MarketingDigest"),
				digest,
			};
		},
	},
	"InboxSplit/get": { capability: CAP_TRIAGE, handler: inboxSplitGet },
	"Triage/previewSplits": {
		capability: CAP_TRIAGE,
		handler: async (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			const draft =
				args.splits !== undefined ? (args.splits as SplitDef[]) : activeSplits(ctx.store);
			const err = validateSplits(draft);
			if (err) {
				throw new MethodError("invalidArguments", err.description ?? "invalid splits");
			}
			const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 15;
			const res = await previewSplits(
				ctx.store,
				ctx.contextualAIEnabled ? ctx.ai : undefined,
				ctx.bucket,
				draft,
				{
					own: ctx.allowedSenders,
					primaryDomain: ctx.domain,
					model: ctx.triageAiModel,
					limit,
					device: args.device === "iPhone" ? "iPhone" : "mac",
				},
			);
			return {
				accountId: ctx.store.accountId,
				...res,
			};
		},
	},
	"Triage/retriage": {
		capability: CAP_TRIAGE,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			requireRetriageGrant(ctx.store, args);
			const force = args.force !== false;
			const contextual = args.contextual !== false;
			let queued = false;
			ctx.store.tx(() => {
				const pending = ctx.store.one(
					"SELECT 1 AS x FROM job WHERE kind = 'retriage' AND state IN ('pending', 'running')",
				);
				if (!pending) {
					ctx.store.enqueueJob("retriage", Date.now(), {
						force,
						contextual,
						routeNewsletters: false,
						cutoff: inboxCutoff(ctx.store),
					});
					queued = true;
				}
			});
			if (queued) ctx.scheduled?.();
			return {
				accountId: ctx.store.accountId,
				queued,
				rulesVersion: RULES_VERSION,
				splitsVersion: splitsVersion(activeSplits(ctx.store)),
			};
		},
	},
	"Triage/review": {
		capability: CAP_TRIAGE,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return reviewQueue(ctx.store);
		},
	},
	"Triage/answer": {
		capability: CAP_TRIAGE,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			return reviewAnswer(ctx, args);
		},
	},
	"Triage/classifications": {
		capability: CAP_TRIAGE,
		handler: (ctx, args) => {
			requireAccount(args, ctx.store.accountId);
			const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 50;
			const splits = activeSplits(ctx.store);
			return {
				accountId: ctx.store.accountId,
				splitsVersion: splitsVersion(splits),
				splits,
				presets: starterPresets(),
				starterVersion: STARTER_VERSION,
				agentScopes: triageScopes(ctx.store),
				aiStatus: decisionStatus(ctx.store),
				dailyBudgetUsed: dailyAiBudgetUsed(ctx.store),
				dailyBudgetLimit: null,
				aiBudgetPaused: gatewayPaused(ctx.store),
				items: recentClassifications(ctx.store, limit),
			};
		},
	},
	...objectMethods(SPAM_RULE, CAP_SPAM),
	"TrackingEvent/get": {
		capability: CAP_TRACKING,
		handler: trackingEventMethods.get,
	},
	"TrackingEvent/changes": {
		capability: CAP_TRACKING,
		handler: trackingEventMethods.changes,
	},
	"TrackingEvent/query": {
		capability: CAP_TRACKING,
		handler: trackingEventQuery,
	},
	// docs/extensions/calendar.md "Event alerts".
	"EventAlert/snooze": {
		capability: CAP_CALENDAR,
		handler: (ctx, args) => {
			const start = mail.utcDateMs(args.start);
			const rid =
				args.recurrenceId === null || args.recurrenceId === undefined
					? null
					: mail.utcDateMs(args.recurrenceId);
			const minutes = args.minutes;
			if (typeof args.eventHref !== "string")
				throw new MethodError("invalidArguments", "eventHref");
			if (start === null) throw new MethodError("invalidArguments", "start");
			if (args.recurrenceId != null && rid === null)
				throw new MethodError("invalidArguments", "recurrenceId");
			if (
				typeof minutes !== "number" ||
				!Number.isInteger(minutes) ||
				minutes < 1 ||
				minutes > MAX_SNOOZE_MINUTES
			)
				throw new MethodError("invalidArguments", "minutes");
			const at = ctx.store.tx(() =>
				snoozeEventAlert(ctx.store, args.eventHref as string, start, rid, minutes),
			);
			if (at === null) throw new MethodError("invalidArguments", "no such event");
			ctx.scheduled?.();
			return {
				accountId: args.accountId,
				at: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z"),
			};
		},
	},
};

function requireRetriageGrant(store: Store, args: Args) {
	if (store.actor?.startsWith("agent:")) {
		if (!triageScopes(store).includes("retriage"))
			throw new MethodError("forbidden", "agents can't retriage inbox");
		if (args.splitsVersion !== splitsVersion(activeSplits(store)))
			throw new MethodError("stateMismatch", "Preview the active splits and supply splitsVersion");
	}
}

function objectMethods(def: TypeDef, capability: string): Record<string, MethodDef> {
	const m = methodsFor(def);
	return {
		[`${def.name}/get`]: { capability, handler: m.get },
		[`${def.name}/changes`]: { capability, handler: m.changes },
		[`${def.name}/query`]: { capability, handler: m.query },
		[`${def.name}/queryChanges`]: { capability, handler: m.queryChanges },
		[`${def.name}/set`]: { capability, handler: m.set },
	};
}

const KNOWN_CAPABILITIES = new Set([
	CAP_ACTIVITY,
	CAP_COLLABORATION,
	CAP_CORE,
	CAP_MAIL,
	CAP_SUBMISSION,
	CAP_THREAD_NOTES,
	CAP_OUTBOUND,
	CAP_AUDIT,
	CAP_SETTINGS,
	CAP_SNOOZE,
	CAP_APNS,
	CAP_CALENDAR,
	CAP_FACTS,
	CAP_TRIAGE,
	CAP_TRACKING,
	CAP_UNSUBSCRIBE,
	CAP_VACATION,
	CAP_SPAM,
	"urn:ietf:params:jmap:websocket",
]);

export interface JmapRequest {
	using: string[];
	methodCalls: Invocation[];
	createdIds?: Record<string, string>;
}

/** Validates the request envelope. Throws RequestError for request-level problems. */
export function validateRequest(body: unknown): JmapRequest {
	const req = body as Partial<JmapRequest> | null;
	if (!req || !Array.isArray(req.using) || !Array.isArray(req.methodCalls)) {
		throw new RequestError("urn:ietf:params:jmap:error:notRequest", 400, "Not a JMAP request");
	}
	for (const cap of req.using) {
		if (!KNOWN_CAPABILITIES.has(cap)) {
			throw new RequestError(
				"urn:ietf:params:jmap:error:unknownCapability",
				400,
				`Unknown capability ${cap}`,
			);
		}
	}
	if (req.methodCalls.length > CORE_LIMITS.maxCallsInRequest) {
		throw new RequestError("urn:ietf:params:jmap:error:limit", 400, "maxCallsInRequest");
	}
	// Every Invocation is [String, Object, String] (RFC 8620 section 3.2).
	for (const call of req.methodCalls as unknown[]) {
		if (
			!Array.isArray(call) ||
			call.length !== 3 ||
			typeof call[0] !== "string" ||
			!isObject(call[1]) ||
			typeof call[2] !== "string"
		)
			throw new RequestError("urn:ietf:params:jmap:error:notRequest", 400, "Bad Invocation");
	}
	if (
		req.createdIds !== undefined &&
		req.createdIds !== null &&
		(!isObject(req.createdIds) || Object.values(req.createdIds).some((v) => typeof v !== "string"))
	)
		throw new RequestError("urn:ietf:params:jmap:error:notRequest", 400, "Bad createdIds");
	return req as JmapRequest;
}

/** Properties holding user text: a value that happens to read "#k1" there isn't a reference. */
const TEXT_KEYS = new Set([
	"subject",
	"value",
	"name",
	"preview",
	"description",
	"textSignature",
	"htmlSignature",
	"textBody",
	"htmlBody",
	"body",
	"text",
	"title",
	"note",
]);

function isObject(v: unknown): v is Args {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * A key with `#creationId` references replaced: the whole key, or any segment of a patch path
 * such as `mailboxIds/#m1`.
 */
function substituteKey(k: string, created: Map<string, string>): string {
	if (!k.includes("#")) return k;
	return k
		.split("/")
		.map((seg) =>
			seg.startsWith("#") && created.has(seg.slice(1))
				? (created.get(seg.slice(1)) as string)
				: seg,
		)
		.join("/");
}

/** Replaces `#creationId` references in id-valued arguments (RFC 8620 section 5.3). */
function substituteCreationIds(value: unknown, created: Map<string, string>): unknown {
	if (typeof value === "string" && value.startsWith("#") && created.has(value.slice(1))) {
		return created.get(value.slice(1));
	}
	if (Array.isArray(value)) return value.map((v) => substituteCreationIds(v, created));
	if (value && typeof value === "object") {
		const out: Args = {};
		for (const [k, v] of Object.entries(value)) {
			const key = substituteKey(k, created);
			// An own property even for "__proto__", so validation sees every key (never a prototype).
			setOwn(
				out,
				key,
				TEXT_KEYS.has(k) || k.startsWith("header:") ? v : substituteCreationIds(v, created),
			);
		}
		return out;
	}
	return value;
}

/**
 * Argument shapes every method of a kind shares (RFC 8620 section 5): a wrong one is
 * invalidArguments, never a crash in the handler.
 */
function checkShapes(name: string, args: Args): void {
	const bad = (what: string) => new MethodError("invalidArguments", what);
	const nullish = (v: unknown) => v === undefined || v === null;
	const stringList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
	const objectMap = (v: unknown) => isObject(v) && Object.values(v).every(isObject);
	if (!nullish(args.properties) && !stringList(args.properties)) throw bad("properties");
	if (name.endsWith("/get") && !nullish(args.ids) && !stringList(args.ids)) throw bad("ids");
	if (name.endsWith("/set")) {
		if (!nullish(args.create) && !objectMap(args.create)) throw bad("create");
		if (!nullish(args.update) && !objectMap(args.update)) throw bad("update");
		if (!nullish(args.destroy) && !stringList(args.destroy)) throw bad("destroy");
		if (!nullish(args.ifInState) && typeof args.ifInState !== "string") throw bad("ifInState");
	}
	if (name === "Email/import" && !objectMap(args.emails)) throw bad("emails");
	if (name.endsWith("/query")) {
		if (!nullish(args.filter) && !isObject(args.filter)) throw bad("filter");
		if (!nullish(args.sort) && !Array.isArray(args.sort)) throw bad("sort");
	}
	if (name.endsWith("/changes") && typeof args.sinceState !== "string") throw bad("sinceState");
	if (name === "EmailSubmission/set") {
		if (!nullish(args.onSuccessUpdateEmail) && !objectMap(args.onSuccessUpdateEmail))
			throw bad("onSuccessUpdateEmail");
		if (!nullish(args.onSuccessDestroyEmail) && !stringList(args.onSuccessDestroyEmail))
			throw bad("onSuccessDestroyEmail");
	}
	if (name === "EmailSubmission/query" && isObject(args.filter)) {
		const f = args.filter as Args;
		for (const k of ["identityIds", "emailIds", "threadIds"])
			if (!nullish(f[k]) && !stringList(f[k])) throw bad(`filter ${k}`);
		for (const k of ["undoStatus", "before", "after"])
			if (!nullish(f[k]) && typeof f[k] !== "string") throw bad(`filter ${k}`);
	}
}

/** maxObjectsInSet (RFC 8620 section 5.3) for every /set and Email/import. */
function checkSetSize(name: string, args: Args): void {
	const keys = (v: unknown) => (v && typeof v === "object" ? Object.keys(v).length : 0);
	let n = 0;
	if (name.endsWith("/set"))
		n =
			keys(args.create) +
			keys(args.update) +
			(Array.isArray(args.destroy) ? args.destroy.length : 0);
	else if (name === "Email/import") n = keys(args.emails);
	if (n > CORE_LIMITS.maxObjectsInSet) throw new MethodError("requestTooLarge");
}

// Check the resolved arguments inside the selected mailbox, including creation and result references.
function sharedAgentMethod(store: Store, name: string, args: Args) {
	const role = store.policy.agentRole;
	if (!role) return;
	if (
		/^(Email|Thread|Mailbox|Identity|EmailSubmission)\/(get|query|queryChanges|changes)$/.test(name)
	)
		return;
	if (name === "Collaboration/get" || name === "Collaboration/set") return; // handler checks note access
	if (role !== "read" && args.create && !args.update && !args.destroy) {
		const items = Object.values(args.create as Record<string, Args>);
		if (name === "Email/set") {
			const drafts = mail.mailboxByRole(store, "drafts");
			if (
				drafts &&
				items.every(
					(item) =>
						isObject(item.mailboxIds) &&
						item.mailboxIds[drafts] === true &&
						Object.keys(item.mailboxIds).length === 1 &&
						isObject(item.keywords) &&
						item.keywords.$draft === true,
				)
			)
				return;
		}
		if (
			role === "send" &&
			name === "EmailSubmission/set" &&
			!args.onSuccessUpdateEmail &&
			!args.onSuccessDestroyEmail &&
			items.every(
				(item) =>
					typeof item.emailId === "string" &&
					store.one(
						"SELECT 1 FROM email_keyword WHERE email_id=? AND keyword='$draft'",
						item.emailId,
					),
			)
		)
			return;
	}
	throw new MethodError("forbidden");
}

export async function runRequest(ctx: sub.SubmissionContext, req: JmapRequest): Promise<Args> {
	const responses: Invocation[] = [];
	const created = new Map(Object.entries(req.createdIds ?? {}));
	const using = new Set(req.using);
	ctx = {
		...ctx,
		trackingUsing: using.has(CAP_TRACKING),
		activityUsing: using.has(CAP_ACTIVITY),
		triageUsing: using.has(CAP_TRIAGE),
	};

	for (const [name, rawArgs, callId] of req.methodCalls) {
		try {
			const def = own(METHODS, name);
			if (!def) throw new MethodError("unknownMethod");
			if (!using.has(def.capability))
				throw new MethodError("unknownMethod", `${def.capability} not in using`);
			let args = resolveReferences(rawArgs, responses);
			if (name === "Core/echo") {
				responses.push([name, args, callId]);
				continue;
			}
			// onSuccess* keys and list entries name creation ids of this method's own creates, so
			// they stay as written; the patches under onSuccessUpdateEmail are substituted.
			const keep = {
				onSuccessUpdateEmail: isObject(args.onSuccessUpdateEmail)
					? Object.fromEntries(
							Object.entries(args.onSuccessUpdateEmail).map(([k, v]) => [
								k,
								substituteCreationIds(v, created),
							]),
						)
					: args.onSuccessUpdateEmail,
				onSuccessDestroyEmail: args.onSuccessDestroyEmail,
			};
			args = substituteCreationIds(args, created) as Args;
			requireAccount(args, ctx.store.accountId);
			checkShapes(name, args);
			checkSetSize(name, args);
			sharedAgentMethod(ctx.store, name, args);
			if (name === "Email/import" && args.contextual !== undefined) {
				if (typeof args.contextual !== "boolean")
					throw new MethodError("invalidArguments", "contextual");
				if (args.contextual) {
					if (!using.has(CAP_TRIAGE))
						throw new MethodError("invalidArguments", "contextual requires triage capability");
					requireRetriageGrant(ctx.store, args);
					if (!ctx.contextualAIEnabled)
						throw new MethodError("invalidArguments", "Contextual triage is disabled");
				}
			}
			if (name === "EmailSubmission/set") {
				args.onSuccessUpdateEmail = keep.onSuccessUpdateEmail;
				args.onSuccessDestroyEmail = keep.onSuccessDestroyEmail;
				const { response, emailSet } = await sub.submissionSet(ctx, args);
				responses.push([name, response, callId]);
				if (emailSet) responses.push(["Email/set", emailSet, callId]);
				recordCreated(response, created);
				continue;
			}
			const result =
				ctx.sharedPush || (ctx.grantId && (name === "PushDevice/get" || name === "PushDevice/set"))
					? scopedPushDevice(ctx, name, args)
					: await def.handler(ctx, args);
			if (PROPERTY_FILTERED.has(name)) filterProperties(result, args.properties);
			responses.push([name, result, callId]);
			recordCreated(result, created);
		} catch (e) {
			if (e instanceof MethodError) {
				responses.push([
					"error",
					{
						type: e.type,
						...(e.description ? { description: e.description } : {}),
						...e.extra,
					},
					callId,
				]);
			} else {
				console.error("JMAP method failed", name, e);
				responses.push([
					"error",
					{ type: "serverFail", description: (e as Error).message },
					callId,
				]);
			}
		}
	}
	return {
		methodResponses: responses,
		createdIds: Object.fromEntries(created),
		sessionState: "1",
	};
}

/** /get handlers that return whole objects: `properties` is applied here (RFC 8620 section 5.1). */
const PROPERTY_FILTERED = new Set([
	"InboxSplit/get",
	"Identity/get",
	"EmailSubmission/get",
	"ThreadNote/get",
	"AuditEntry/get",
	"VacationResponse/get",
]);

function filterProperties(result: Args, properties: unknown): void {
	if (!Array.isArray(properties) || !Array.isArray(result.list)) return;
	const wanted = new Set(properties as string[]);
	result.list = (result.list as Args[]).map((obj) =>
		Object.fromEntries(Object.entries(obj).filter(([k]) => k === "id" || wanted.has(k))),
	);
}

function recordCreated(result: Args, created: Map<string, string>): void {
	const c = result.created as Record<string, { id?: string }> | undefined;
	if (!c) return;
	for (const [cid, obj] of Object.entries(c)) if (obj?.id) created.set(cid, obj.id);
}

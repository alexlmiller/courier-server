// SPDX-License-Identifier: AGPL-3.0-only
// Shared policy, mailbox-local evidence. Explicit overrides, strict DMARC, contacts
// and the existing rule/Bayes score are handled before this stage by ingestVerdict.
import { ownPreview } from "../jmap/mail";
import { findObjects } from "../jmap/objects";
import type { ParsedEmail } from "../mailcore";
import {
	fitHybrid,
	HYBRID_MAX_ROWS,
	type HybridFit,
	isHybridFit,
	predictHybrid,
} from "./hybrid-fit";
import { deliverySignals, signalKeys } from "./hybrid-signals";
import { STARTER_CUTOFF, starterScore } from "./hybrid-starter";
import type { AuthOrigin } from "./spam";
import type { Store } from "./store";

export const HYBRID_KEY = "server.hybridSpam";
export const HYBRID_META = "spam_hybrid_v1";
export interface Sample {
	signals: Record<string, number>;
	junk: boolean;
	thread: string;
	sender: string | null;
	kept: boolean;
	starred: boolean;
}
export interface Profile {
	protectedSenders: string[];
	repeatedJunk: string[];
	model: HybridFit | null;
}

export function hybridEnabled(store: Store): boolean {
	const setting = findObjects(store, "Setting", "key", HYBRID_KEY)[0];
	return !setting || setting.value === true;
}

// Stored parses omit searchText and decoded markup. Use only inputs available
// identically at scoring and training. Do not look up senders or links.
export function mailSignals(parsed: ParsedEmail, origin: AuthOrigin = {}) {
	return deliverySignals(
		{ ...parsed, searchText: "", preview: ownPreview(parsed).slice(0, 170) },
		"",
		undefined,
		origin,
	);
}

/** Oldest first. Only labelled mail, never previous predictions. */
export function buildProfile(samples: readonly Sample[]): Profile {
	const rows = samples.slice(-HYBRID_MAX_ROWS);
	const prior = new Map<
		string,
		{ good: Set<string>; bad: Set<string>; kept: boolean; starred: boolean }
	>();
	for (const row of rows) {
		if (!row.sender || row.sender.length > 320 || row.signals.authenticated !== 1) continue;
		const address = row.sender.toLowerCase();
		const p = prior.get(address) ?? {
			good: new Set<string>(),
			bad: new Set<string>(),
			kept: false,
			starred: false,
		};
		if (row.junk) p.bad.add(row.thread);
		else {
			p.good.add(row.thread);
			p.kept ||= row.kept;
			p.starred ||= row.starred;
		}
		prior.set(address, p);
	}
	const protectedSenders: string[] = [],
		repeatedJunk: string[] = [];
	for (const [sender, p] of prior) {
		if (!p.bad.size && (p.starred || (p.good.size >= 2 && p.kept))) protectedSenders.push(sender);
		if (!p.good.size && p.bad.size >= 2) repeatedJunk.push(sender);
	}
	// Corrections overrepresent Junk. Do not let a handful of reads turn
	// nearly every unseen message into a positive prediction.
	const ham = rows.filter((row) => !row.junk).length;
	let remaining = Math.floor(ham / 2);
	const selected = rows
		.slice()
		.reverse()
		.filter((row) => !row.junk || remaining-- > 0)
		.reverse();
	return { protectedSenders, repeatedJunk, model: fitHybrid(selected) };
}

function readProfile(store: Store): Profile | null {
	const raw = store.meta(HYBRID_META);
	if (!raw) return null;
	const p = JSON.parse(raw) as Profile;
	for (const list of [p.protectedSenders, p.repeatedJunk]) {
		if (
			!Array.isArray(list) ||
			list.length > HYBRID_MAX_ROWS ||
			!list.every((v) => typeof v === "string" && v.length <= 320)
		)
			return null;
	}
	if (
		p.model !== null &&
		(!isHybridFit(p.model) ||
			p.model.keys.length !== signalKeys.length ||
			!signalKeys.every((key, i) => key === p.model?.keys[i]))
	)
		return null;
	return p;
}

/** The broader hybrid thresholds are scores, not calibrated probabilities. */
export function modelDecision(kernel: number, tree: number, warning: boolean): string | null {
	if (!Number.isFinite(kernel) || !Number.isFinite(tree)) return null;
	if (kernel >= 0.85) return "hybrid: strong mailbox similarity";
	if (kernel >= 0.5 && tree >= 0.5) return "hybrid: both mailbox models";
	if (warning && (kernel >= 0.5 || tree >= 0.5)) return "hybrid: starter and mailbox model";
	return null;
}

export function hybridReason(
	profile: Profile | null,
	signals: Record<string, number>,
	authFrom: string | null,
	heuristic: number,
): string | null {
	if (authFrom && signals.authenticated === 1) {
		if (profile?.protectedSenders.includes(authFrom)) return null;
		if (profile?.repeatedJunk.includes(authFrom)) return "hybrid: repeated authenticated junk";
	}
	// An unknown domain, missing authentication or promotional language
	// alone never counts as corroboration.
	const suspicious =
		heuristic >= 2 ||
		(!!signals.replyDiff && !!(signals.urgent || signals.action || signals.prize)) ||
		(!signals.authenticated &&
			!!signals.action &&
			!!(signals.prize || signals.urgent || signals.alert));
	const warning = suspicious && starterScore(signals) >= STARTER_CUTOFF;
	if (warning && heuristic >= 2) return "hybrid: starter and spam rules";
	if (!profile?.model) return null;
	const { kernel, tree } = predictHybrid(profile.model, signals);
	return modelDecision(kernel, tree, warning);
}

export function hybridVerdict(
	store: Store,
	parsed: ParsedEmail,
	authFrom: string | null,
	heuristic: number,
): string | null {
	try {
		if (!hybridEnabled(store)) return null;
		return hybridReason(readProfile(store), mailSignals(parsed), authFrom, heuristic);
	} catch {
		// A broken derived model must never prevent receipt processing or log mail.
		console.warn("Mailbox spam model unavailable");
		return null;
	}
}

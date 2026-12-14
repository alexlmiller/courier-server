// SPDX-License-Identifier: AGPL-3.0-only
// Offline experiments only. Never return individual rows, learned state, tokens or scores.

import { scamDemand } from "../../src/account/scam.ts";
import {
	BAYES_MIN_HAM,
	BAYES_MIN_JUNK,
	BAYES_STRONG_PROB,
	learnSpamBayes,
	scoreSpamBayes,
} from "../../src/account/spam-bayes.ts";
import { isBulk, isRoleSender } from "../../src/push/policy.ts";
import {
	DEFAULT_SEED,
	predictImportance,
	registrableDomain,
	shuffledOrder,
	trainBinaryWeights,
} from "../../src/triage/model.ts";
import { actionableReason } from "../../src/triage/rules.ts";
import { fitBoosted } from "./boost.mjs";
import { checkedSignals, compareSignals } from "./delivery.mjs";
import { senderHistory } from "./history.mjs";
import { fitKernel } from "./kernel.mjs";
import { attentionExamples } from "./scenarios.mjs";

const DAY = 86400000;
const count = (rows, predicate) => rows.filter(predicate).length;
const isJunk = (x) => x.junk;
const engaged = (x) => x.replied || x.star;
const observable = (x) => !x.junk && x.mature;

// A prospective replay. Assign each thread to its earliest window, including Sent.
// Do not update a previous window with a reply observed after its cutoff.
function partition(messages, bounds) {
	const groups = [[], [], []],
		threads = new Map(),
		seen = new Set(),
		latest = new Map();
	const excluded = { sent: 0, earlierThread: 0, duplicate: 0 };
	// Imports often share timestamps. Keep replay independent of batch order.
	const compare = (a, b) =>
		a.time - b.time ||
		compareSignals(a.delivery, b.delivery) ||
		(a.thread < b.thread ? -1 : a.thread > b.thread ? 1 : 0);
	for (const m of [...messages].sort(compare)) {
		const phase = bounds.findIndex((t) => m.time < t);
		if (phase < 0) continue;
		if (!threads.has(m.thread)) threads.set(m.thread, phase);
		const prev = latest.get(m.thread);
		if (m.sent) {
			latest.delete(m.thread);
			excluded.sent++;
			if (prev && prev.phase === phase && m.time > prev.time && m.time - prev.time <= 2 * DAY)
				prev.replied = true;
			continue;
		}
		if (threads.get(m.thread) !== phase) {
			excluded.earlierThread++;
			continue;
		}
		const key = JSON.stringify([
			m.from.toLowerCase(),
			m.subject.slice(0, 500),
			m.preview.slice(0, 170),
		]);
		if (seen.has(key)) {
			excluded.duplicate++;
			continue;
		}
		seen.add(key);
		const row = {
			...describe(m),
			thread: m.thread,
			contact: m.contact,
			phase,
			time: m.time,
			mature: m.time + 2 * DAY <= bounds[phase],
			replied: false,
			star: !!m.star,
			junk: !!m.junk,
			trash: !!m.trash,
		};
		latest.set(m.thread, row);
		groups[phase].push(row);
	}
	return { groups, excluded };
}

// Only the boolean flags below enter the structural model. The private Bayes
// comparison separately needs text and sender tokens. Never serialize either.
function describe(m) {
	const sub = m.subject.slice(0, 500),
		body = m.preview.slice(0, 170),
		addr = m.from.toLowerCase();
	const dom = addr.split("@").at(-1) || "",
		local = addr.split("@")[0] || "";
	const reply = /^\s*(?:re|aw|sv):/i.test(sub) || !!m.isReply;
	const signals = m.delivery === undefined ? null : checkedSignals(m.delivery);
	const headers = m.bulk || signals?.bulk ? [["Precedence", "bulk"]] : [];
	if (signals?.list) headers.push(["List-ID", "present"]);
	if (signals?.unsubscribe) headers.push(["List-Unsubscribe", "present"]);
	const p = {
		from: [{ email: addr, name: null }],
		subject: sub,
		preview: body,
		searchText: body,
		headers,
		inReplyTo: reply ? ["1"] : [],
		references: [],
	};
	const text = `${sub} ${body}`.toLowerCase().replace(/\s+/g, " ");
	const actionable = !!actionableReason(p),
		demand = !!scamDemand(p),
		role = isRoleSender(addr),
		bulk = isBulk(p);
	const urgent =
		/\b(urgent|immediately|last chance|act now|limited time|expires? today|final (notice|reminder)|action required|suspend(ed)?|locked|warning)\b/i.test(
			text,
		);
	const risk =
		/\b(bitcoin|crypto|casino|jackpot|giveaway|betting|loan|debt|meds|pharmacy|viagra|lottery|beneficiary|unclaimed|cash prize|forex|earn money|risk[- ]free|winner|refund due|you('ve| have)? won|claim (your|now)|gift card|reward waiting)\b/i.test(
			text,
		);
	const ask =
		/\b(can you|could you|would you|will you|thoughts on|let me know|any update|do you|your thoughts|please (check|confirm|review|send|share|reply)|are you|what do you|when can|how about)\b/i.test(
			text,
		);
	const automated =
		/^(no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|updates?|alerts?|billing|orders?|receipts?|info|newsletter|mail|news|marketing|deals|hello|contact|support|noreply|service|sales|shop|team)(?:$|[._+-])/.test(
			local,
		);
	const marketing =
		/\b(free shipping|unsubscribe|buy now|shop now|special offer|flash sale|promo code|deals?|discount|clearance|newsletter|weekly digest|on sale)\b|\d%\s*off/i.test(
			text,
		);
	const order =
		/\b(receipt|shipped|delivery|delivered|statement|invoice|payment|paid|reservation|booking|order|package|ticket|flight|subscription|tracking)\b/i.test(
			text,
		);
	const code =
		/\b(passcode|verification code|one[- ]time|security code|otp|confirm your (email|account)|password reset|sign[- ]in (code|link)|access code)\b/i.test(
			text,
		);
	const domainFree =
		/^(gmail|googlemail|icloud|hotmail|live|yahoo|protonmail|outlook|aol|fastmail|me)\.(com|net)$/.test(
			dom,
		);
	const n = dom.split(".").length,
		highTld =
			/\.(?:click|xyz|top|buzz|vip|win|monster|link|cam|loan|live|icu|site|shop|sbs|beauty|rest|cfd|today|fit|fun)$/.test(
				dom,
			);
	const allCaps = /[A-Z]{4}/.test(sub) && sub.toUpperCase() === sub,
		price = /[$£€]\s?\d/.test(text),
		askMark = text.includes("?"),
		manyDigits = /\d{4,}/.test(sub);
	const direct = (ask || askMark) && !bulk && !automated && !marketing && !role;
	const flags = [
		role,
		bulk,
		reply,
		actionable,
		demand,
		urgent,
		risk,
		ask,
		automated,
		marketing,
		order,
		code,
		domainFree,
		highTld,
		n > 2,
		n > 3,
		allCaps,
		price,
		askMark,
		manyDigits,
		direct,
		reply && !bulk && !role,
		!!m.attachment,
		/\d{3,}/.test(local),
		/\d/.test(dom),
		local.length > 22,
		dom.length > 28,
		/[-_]/.test(dom),
		/^[a-z]{2,20}[._-][a-z]{2,20}$/.test(local),
		/^[a-z]{2,14}$/.test(local),
		!sub.trim(),
		sub.length < 22,
		sub.length >= 60,
		/(?:!{2,}|[!?]{3,})/.test(sub),
		/!/.test(sub),
		/[\u{1F000}-\u{1FFFF}]/u.test(sub),
		/[\u200B-\u200F\u202A-\u202E\uFEFF]/u.test(text),
		/https?:\/\//.test(text),
		/https?:\/\/\S{32}/.test(text),
		/\b(click|tap|open (now|here)|download|view online|read more|view in browser)\b/i.test(text),
		/^\s*(?:hi|hey|hello|dear|good morning)\b/i.test(body),
		/\b(meet(ing)?|lunch|available|call|schedule|tomorrow|following up|catch up)\b/.test(text),
		/\b(partner(ship)?|outreach|backlinks?|business opportunity|seo|leads?|quick question|hoping to|noticed your|reaching out|scale your)\b/.test(
			text,
		),
		/\b(account|payment|card|verify|password|renewal|storage|login|access)\b/.test(text) && urgent,
		/\b(password|bank|gift cards?|bitcoin|verification code|passcode)\b/.test(text) && ask,
		risk && price,
		highTld && risk,
		reply && direct,
		!role && !bulk && !automated && !marketing && !order,
		/\b(sale|offer|expires?|ends?|special|last day|limited|save)\b/i.test(sub),
		/\b(rescheduled|cancelled|canceled|outage|shutoff|closed|disruption|delayed|closure|emergency|dismissal)\b/.test(
			text,
		),
		/\b(sale|claim|buy now|click|earn|redeem|pay)\b/.test(text) && price,
	];
	const features = flags.flatMap((x, i) => (x ? [{ idx: i, val: 1 }] : []));

	return { parsed: p, features, sender: addr, signals };
}

// Emulate only the two token-count operations used by the production learner.
// Nothing here opens a database, calls the network or updates mailbox state.
function privateBayes(rows) {
	const positives = count(rows, isJunk);
	if (positives < BAYES_MIN_JUNK || rows.length - positives < BAYES_MIN_HAM) return null;
	const totals = new Map(),
		tokens = new Map();
	const memory = {
		meta: (key) => totals.get(key),
		setMeta: (k, v) => totals.set(k, v),
		run: (sql, token, junk, ham) => {
			if (!sql.startsWith("INSERT INTO spam_token")) throw new Error("Unexpected token update");
			const r = tokens.get(token) ?? { token, junk: 0, ham: 0 };
			r.junk += junk;
			r.ham += ham;
			tokens.set(token, r);
		},
		all: (sql, ...keys) => {
			if (!sql.startsWith("SELECT token, junk, ham FROM spam_token"))
				throw new Error("Unexpected token query");
			return keys.flatMap((k) => (tokens.has(k) ? [tokens.get(k)] : []));
		},
	};
	for (const r of rows) learnSpamBayes(memory, r.parsed, r.junk ? "junk" : "ham", { now: 0 });
	return (x) => scoreSpamBayes(memory, x.parsed).prob ?? 0;
}

function train(rows, target, epochs = 36) {
	const n = count(rows, target);
	if (n === 0 || n === rows.length) return null;
	const weights = trainBinaryWeights(
		rows.map((x) => ({ features: x.features, label: target(x) ? 1 : 0, weight: 1 })),
		{ epochs },
	);
	return (x) => predictImportance(weights, x.features);
}

function cohort(rows) {
	const eligible = rows.filter(observable);
	return {
		messages: rows.length,
		junk: count(rows, isJunk),
		trashOutsideJunk: count(rows, (x) => x.trash && !x.junk),
		eligible: eligible.length,
		engaged: count(eligible, engaged),
		replied: count(eligible, (x) => x.replied),
	};
}

export function evaluateInbox(messages, synthetic, bounds, ranks = null) {
	if (
		bounds.length !== 3 ||
		!bounds.every((t, i) => Number.isSafeInteger(t) && t > 0 && (!i || t > bounds[i - 1]))
	)
		throw new Error("Invalid cutoffs");
	for (const m of messages) {
		if (
			!Number.isSafeInteger(m.time) ||
			m.time <= 0 ||
			typeof m.thread !== "string" ||
			!m.thread ||
			(m.recipients !== undefined &&
				(!m.sent ||
					!Array.isArray(m.recipients) ||
					!m.recipients.every(
						(a) => typeof a === "string" && /^[^\s<>@,]+@[^\s<>@,]+$/.test(a),
					))) ||
			(m.contact !== undefined && (m.sent || typeof m.contact !== "boolean")) ||
			!["sent", "junk", "trash", "star", "bulk", "isReply", "attachment"].every(
				(k) => m[k] === undefined || typeof m[k] === "boolean",
			) ||
			(!m.sent &&
				(!["from", "subject", "preview"].every((k) => typeof m[k] === "string") ||
					!m.from.trim() ||
					typeof m.junk !== "boolean"))
		)
			throw new Error("Invalid record");
	}
	const { groups, excluded } = partition(messages, bounds);
	const [training, validation, test] = groups;
	const known = new Set(
		messages.filter((m) => !m.sent && m.time < bounds[1]).map((m) => m.from.toLowerCase()),
	);
	const unseen = (x) => !known.has(x.sender);
	if (groups.some((group) => !group.length)) throw new Error("Empty window");
	const example = (r) => ({
		...describe({
			from: r.from,
			subject: r.subject,
			preview: r.body ?? "",
			bulk: isBulk({ headers: Object.entries(r.headers ?? {}) }),
		}),
		junk: r.expected === "junk",
		star: r.expected === "important",
		replied: false,
	});
	const publicExamples = synthetic.map(example);
	const summary = (rows, detect) => {
		const hits = rows.filter(detect);
		return {
			junk: count(hits, isJunk),
			...(rows === test ? { unseenJunk: count(hits, (x) => isJunk(x) && unseen(x)) } : {}),
			nonJunk: count(hits, (x) => !x.junk),
			ofWhichTrash: count(hits, (x) => !x.junk && x.trash),
		};
	};
	// Pick a cutoff using validation negatives only. Report the cost on future mail.
	function calibrated(score, minimum) {
		if (!score || !validation.some(isJunk) || !validation.some((x) => !x.junk)) return null;
		let threshold = minimum;
		for (const x of validation) if (!x.junk) threshold = Math.max(threshold, score(x) + 1e-10);
		if (threshold > 1) return null;
		const detect = (x) => score(x) >= threshold;
		return detect;
	}
	const bayes = privateBayes(training);
	const withoutTrash = privateBayes(training.filter((x) => x.junk || !x.trash));
	const fresh = train(publicExamples, isJunk, 100);
	const checkedBayes = calibrated(bayes, BAYES_STRONG_PROB);
	const checkedStructure = calibrated(train(training, isJunk), 0.5);
	const measure = (detect) =>
		detect ? { validation: summary(validation, detect), test: summary(test, detect) } : null;
	const either =
		checkedBayes && checkedStructure ? (x) => checkedBayes(x) || checkedStructure(x) : null;
	const spam = {
		unseenJunk: count(test, (x) => x.junk && unseen(x)),
		synthetic: fresh ? summary(test, (x) => fresh(x) >= 0.9) : null,
		bayes: bayes ? summary(test, (x) => bayes(x) >= BAYES_STRONG_PROB) : null,
		bayesExcludingTrash: withoutTrash
			? summary(test, (x) => withoutTrash(x) >= BAYES_STRONG_PROB)
			: null,
		calibratedBayes: measure(checkedBayes),
		structural: measure(checkedStructure),
		either: measure(either),
	};
	if (ranks) {
		// Fit a separate model so each comparison has an unchanged control.
		const augment = (x) => {
			const domain = registrableDomain(x.sender.split("@").at(-1));
			const tier = ranks(domain);
			const extra = [tier === 0, tier > 0, tier === 2].flatMap((match, i) =>
				match ? [{ idx: 200 + i, val: 1 }] : [],
			);
			return { ...x, features: x.features.concat(extra) };
		};
		const predict = train(training.map(augment), isJunk);
		function compare(budget) {
			if (!either || !predict) return null;
			const score = (x) => predict(augment(x));
			const negatives = validation
				.filter((x) => !x.junk)
				.map(score)
				.sort((a, b) => b - a);
			const cutoff = Math.max(0.5, negatives[Math.floor(negatives.length * budget)]);
			return measure((x) => either(x) || score(x) > cutoff);
		}
		spam.withDomainRanks = compare(0);
		spam.reviewWithDomainRanks = compare(0.02);
	}
	// The fixed operating points use all earlier mail. Only the calibrated
	// comparison holds out validation and picks its cutoff before the test.
	const incoming = training.concat(validation, test);
	let history;
	if (incoming.some((x) => x.signals)) {
		if (!incoming.every((x) => x.signals)) throw new Error("Partial delivery signals");
		const previous = training.concat(validation);
		const earlierDomains = new Set([...known].map((x) => registrableDomain(x.split("@").at(-1))));
		const freshDomain = (x) => !earlierDomains.has(registrableDomain(x.sender.split("@").at(-1)));
		const report = (detect) => {
			const hits = test.filter(detect);
			return {
				...summary(test, detect),
				unseenDomainJunk: count(hits, (x) => x.junk && freshDomain(x)),
				unseenDomainNonJunk: count(hits, (x) => !x.junk && freshDomain(x)),
				engagedNonJunk: count(hits, (x) => observable(x) && engaged(x)),
			};
		};
		const kernel = fitKernel(previous);
		const kernelScores = kernel ? new Map(test.map((x) => [x, kernel(x.signals)])) : null;
		const initial = fitBoosted(training);
		const strict = calibrated(initial ? (x) => initial(x.signals) : null, 0.5);
		const fitted = fitBoosted(previous);
		const scores = fitted ? new Map(test.map((x) => [x, fitted(x.signals)])) : null;
		const at = (threshold) => (scores ? report((x) => scores.get(x) >= threshold) : null);
		history = senderHistory(previous, messages, bounds[1]);
		// Compare against the exact same scores. Never change a strict DMARC failure.
		const withHistory = (scores) =>
			scores
				? report((x) => {
						const flag = scores.get(x) >= 0.5;
						if (x.signals.dmarcFail && x.signals.strict) return flag;
						const { protect, repeatedJunk } = history(x);
						return repeatedJunk || (flag && !protect);
					})
				: null;
		spam.delivery = {
			history: {
				sent: report((x) => history(x).sent),
				contact: report((x) => history(x).contact),
				protect: report((x) => history(x).protect),
				repeatedJunk: report((x) => history(x).repeatedJunk),
				kernel50: withHistory(kernelScores),
				at50: withHistory(scores),
			},
			unseenDomainJunk: count(test, (x) => x.junk && freshDomain(x)),
			unseenDomainNonJunk: count(test, (x) => !x.junk && freshDomain(x)),
			calibrated: strict ? report(strict) : null,
			kernel85: kernelScores ? report((x) => kernelScores.get(x) >= 0.85) : null,
			kernel50: kernelScores ? report((x) => kernelScores.get(x) >= 0.5) : null,
			kernel25: kernelScores ? report((x) => kernelScores.get(x) >= 0.25) : null,
			at95: at(0.95),
			at80: at(0.8),
			at50: at(0.5),
			at25: at(0.25),
			at10: at(0.1),
		};
	}
	// A common attention budget measures ranking. It never sets an Important label.
	const eligible = test.filter(observable);
	function rank(score) {
		if (!score || !eligible.length) return null;
		// Shuffle with a fixed seed before sorting, so ties don't favor older mail.
		const top = shuffledOrder(eligible.length, DEFAULT_SEED, 0)
			.map((i) => eligible[i])
			.map((x) => ({ x, score: score(x) }))
			.sort((a, b) => b.score - a.score)
			.slice(0, Math.ceil(eligible.length * 0.1))
			.map((r) => r.x);
		return {
			selected: top.length,
			engaged: count(top, engaged),
			unseenEngaged: count(top, (x) => engaged(x) && unseen(x)),
			trash: count(top, (x) => x.trash),
		};
	}
	const conversations = train(
		publicExamples.filter((x) => !x.junk).concat(attentionExamples().map(example)),
		engaged,
		100,
	);
	const important = {
		unseenEngaged: count(eligible, (x) => engaged(x) && unseen(x)),
		synthetic: rank(
			train(
				publicExamples.filter((x) => !x.junk),
				engaged,
				100,
			),
		),
		conversations: rank(conversations),
		structural: rank(train(training.filter(observable), engaged)),
	};
	if (history) {
		// Hold the review budget fixed. Repeated incoming mail alone cannot raise priority.
		important.contacts = rank(
			conversations
				? (x) => {
						const { sent, contact } = history(x);
						const { role, automated, bulk, list, unsubscribe } = x.signals;
						const personal =
							(sent || contact) && !(role || automated || bulk || list || unsubscribe);
						return conversations(x) + Number(personal);
					}
				: null,
		);
		const engagementModel = fitBoosted(
			training.filter(observable).map((x) => ({ signals: x.signals, junk: engaged(x) })),
		);
		important.delivery = rank(engagementModel ? (x) => engagementModel(x.signals) : null);
	}
	return {
		excluded,
		training: cohort(training),
		validation: cohort(validation),
		test: cohort(test),
		spam,
		important,
	};
}

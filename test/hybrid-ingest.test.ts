// SPDX-License-Identifier: AGPL-3.0-only
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { checkServerSetting } from "../src/account/config";
import {
	buildProfile,
	HYBRID_KEY,
	HYBRID_META,
	hybridEnabled,
	hybridReason,
	mailSignals,
	modelDecision,
	type Profile,
} from "../src/account/hybrid";
import { isHybridFit } from "../src/account/hybrid-fit";
import { queueSpamTraining, trainingSamples, trainSpam } from "../src/account/hybrid-train";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { googleAction } from "../src/google/account";
import { insertEmail, mailboxByRole } from "../src/jmap/mail";
import { ingestVerdict } from "../src/jmap/spam";
import { parseEmail } from "../src/mailcore";

const now = Date.now() - 60000;
let seq = 0;
function message(from: string, mx = "mx.cloudflare.net", to = "self@example.test") {
	const domain = from.split("@")[1];
	return parseEmail(
		new TextEncoder().encode(
			[
				`Received: from mail.example by ${mx} with ESMTP`,
				...(mx ? [`Authentication-Results: ${mx}; dmarc=pass header.from=${domain}`] : []),
				`From: <${from}>`,
				`To: <${to}>`,
				`Subject: Notes ${++seq}`,
				`Message-ID: <${seq}@mail.example>`,
				"X-Gmail-Labels: Spam,Starred",
				"",
				"Synthetic private text",
			].join("\r\n"),
		),
	);
}

function add(
	store: Store,
	from: string,
	role = "inbox",
	labels?: string[],
	to?: string,
	source = "g",
) {
	const parsed = message(from, labels ? "mx.google.com" : "mx.cloudflare.net", to);
	const id = insertEmail(store, {
		parsed,
		blobId: "b" + seq,
		receiptId: labels ? null : "r" + seq,
		receivedAt: now - 1000 + seq,
		importedBy: labels ? "google" : null,
		mailboxIds: [mailboxByRole(store, role) as string],
		keywords: labels?.includes("STARRED") ? ["$flagged"] : [],
	});
	if (labels)
		store.run(
			"INSERT INTO gmail_item(source,remote_id,email_id,labels,status,inventory,size) VALUES(?,?,?,?,'imported',1,1)",
			source,
			"remote" + seq,
			id,
			JSON.stringify(labels),
		);
	return id;
}

function correct(store: Store, id: string, verdict: string, actor = "owner") {
	store.run(
		"INSERT INTO spam_correction(email_id,verdict,actor,at) VALUES(?,?,?,?)",
		id,
		verdict,
		actor,
		now,
	);
}
function signal(store: Store, id: string, kind: string, actor = "owner") {
	store.run(
		"INSERT INTO triage_signal(email_id,kind,actor,at) VALUES(?,?,?,?)",
		id,
		kind,
		actor,
		now,
	);
}
async function account() {
	const stub = namedStub(env, "hybrid-" + crypto.randomUUID());
	await stub.sortingAdmin();
	return stub;
}

it("uses broader voting only with sufficient evidence", () => {
	expect(modelDecision(0.85, 0, false)).toContain("strong");
	expect(modelDecision(0.5, 0.5, false)).toContain("both");
	expect(modelDecision(0.1, 0.5, true)).toContain("starter");
	expect(modelDecision(0.5, 0.1, true)).toContain("starter");
	expect(modelDecision(0.84, 0.49, false)).toBeNull();
	expect(modelDecision(0, 0.99, false)).toBeNull();
	expect(modelDecision(0.49, 0.49, true)).toBeNull();
	expect(modelDecision(Number.NaN, 0.95, true)).toBeNull();
});

it("requires distinct, unopposed authenticated threads and counts kept mail for trust", () => {
	const sender = "sam@letters.test";
	const row = {
		sender,
		signals: mailSignals(message(sender)),
		junk: false,
		thread: "a",
		kept: false,
		starred: false,
	};
	const other = { ...row, thread: "b" };
	expect(buildProfile([row, other]).protectedSenders).toEqual([]);
	expect(buildProfile([row, { ...other, kept: true }]).protectedSenders).toEqual([sender]);
	expect(buildProfile([{ ...row, starred: true }]).protectedSenders).toEqual([sender]);
	const junk = { ...row, junk: true };
	expect(buildProfile([junk, junk]).repeatedJunk).toEqual([]);
	expect(buildProfile([junk, { ...junk, thread: "b" }, other]).repeatedJunk).toEqual([]);
	const profile = buildProfile([junk, { ...junk, thread: "b" }]);
	expect(hybridReason(profile, row.signals, sender, 0)).toContain("repeated");
	expect(hybridReason(profile, row.signals, "other@letters.test", 0)).toBeNull();
	expect(hybridReason(profile, mailSignals(message(sender, "")), sender, 0)).toBeNull();
});

it("trains through the scheduled job, persists only in this mailbox and waits a day", async () => {
	const stub = await account();
	await runInDurableObject(stub, (instance, state) => {
		const db = new Store(state.storage, "alex", "owner");
		expect(hybridEnabled(db)).toBe(true);
		expect(checkServerSetting(db, HYBRID_KEY, "true")?.type).toBe("invalidProperties");
		expect(checkServerSetting(db.as("agent:test"), HYBRID_KEY, false)?.type).toBe("forbidden");
		db.tx(() => {
			for (let i = 0; i < 5; i++) correct(db, add(db, "pat@repeat.example", "junk"), "junk");
			for (let i = 0; i < 15; i++) signal(db, add(db, "friend@home.example"), "seen");
		});
		queueSpamTraining(db, now);
		queueSpamTraining(db, now);
		expect(db.all("SELECT id FROM job WHERE kind='spam-train'")).toHaveLength(1);
		instance.armAlarm();
	});
	await runDurableObjectAlarm(stub);
	await runInDurableObject(stub, (_, state) => {
		const db = new Store(state.storage, "alex");
		const raw = db.meta(HYBRID_META);
		expect(raw).toBeDefined();
		expect(raw).not.toContain("Synthetic private text");
		const profile = JSON.parse(raw as string) as Profile;
		expect(isHybridFit(profile.model)).toBe(true);
		expect(profile.model?.samples).toHaveLength(20);
		expect(ingestVerdict(db, message("pat@repeat.example")).reason).toBe(
			"hybrid: repeated authenticated junk",
		);
		expect(ingestVerdict(db, message("friend@home.example")).junk).toBe(false);
		const last = Number(db.meta(HYBRID_META + "_at"));
		queueSpamTraining(db, last + 86399999);
		expect(db.all("SELECT id FROM job WHERE kind='spam-train' AND state='pending'")).toHaveLength(
			0,
		);
		queueSpamTraining(db, last + 86400000);
		expect(db.all("SELECT id FROM job WHERE kind='spam-train' AND state='pending'")).toHaveLength(
			1,
		);
		db.tx(() => db.setMeta(HYBRID_META, "{"));
		expect(ingestVerdict(db, message("pat@repeat.example")).junk).toBe(false);
	});
	await runInDurableObject(await account(), (_, state) => {
		const db = new Store(state.storage, "alex");
		expect(db.meta(HYBRID_META)).toBeUndefined();
		expect(ingestVerdict(db, message("pat@repeat.example")).junk).toBe(false);
	});
});

it("uses the last human correction and ignores agent actions, unstars, automatic filings and disposal", async () => {
	await runInDurableObject(await account(), (_, state) => {
		const db = new Store(state.storage, "alex", "owner");
		db.tx(() => {
			const id = add(db, "corrected@work.example");
			correct(db, id, "junk");
			correct(db, id, "notjunk");
			correct(db, add(db, "agent@work.example"), "junk", "agent:test");
			signal(db, add(db, "robot@work.example"), "seen", "agent:test");
			signal(db, add(db, "unstar@work.example"), "flagged");
			signal(db, add(db, "auto@work.example", "junk"), "seen");
			add(db, "trash@work.example", "trash");
			add(db, "inbox@work.example");
			add(db, "outside@work.example", "junk", ["SPAM"], undefined, "takeout");
		});
		expect(trainingSamples(db, now)).toEqual([
			expect.objectContaining({ sender: "corrected@work.example", junk: false }),
		]);
	});
});

it("accepts provider labels independently of Trash, protects verified Sent and invalidates on unlink or purge", async () => {
	await runInDurableObject(await account(), async (_, state) => {
		const db = new Store(state.storage, "alex", "owner");
		db.tx(() => {
			db.run(
				"INSERT INTO gmail_source(id,subject,email,mode,status) VALUES('g','id','self@example.test','sync','complete')",
			);
			add(db, "alert@work.example", "junk", ["SPAM"]);
			add(db, "news@work.example", "trash", ["TRASH"]);
			add(db, "new@work.example", "inbox", ["STARRED"]);
			add(db, "self@example.test", "sent", ["SENT"], "sent@work.example");
			add(db, "other@example.test", "sent", ["SENT"], "forged@work.example");
			add(db, "self@example.test", "drafts", ["DRAFT", "SENT"], "draft@work.example");
		});
		expect(trainingSamples(db, now)).toMatchObject([
			{ sender: "alert@work.example", junk: true },
			{ sender: "news@work.example", junk: false, kept: false },
			{ sender: "new@work.example", junk: false, starred: true },
		]);
		trainSpam(db, now);
		const profile = JSON.parse(db.meta(HYBRID_META) as string) as Profile;
		expect(profile.protectedSenders.sort()).toEqual(["new@work.example", "sent@work.example"]);
		await googleAction(db, env, { kind: "unlink", id: "g" });
		expect(db.meta(HYBRID_META)).toBeUndefined();
		expect(db.meta(HYBRID_META + "_at")).toBeUndefined();
		expect(trainingSamples(db, now)).toEqual([]);
		trainSpam(db, now);
		await googleAction(db, env, {
			kind: "purge",
			id: "g",
			confirmation: "self@example.test",
			generation: 1,
		});
		expect(db.meta(HYBRID_META)).toBeUndefined();
	});
});

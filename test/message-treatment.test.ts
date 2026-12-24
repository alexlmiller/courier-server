// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/account/migrations";
import { matchRoutingRule } from "../src/account/routing";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { insertEmail, mailboxByRole } from "../src/jmap/mail";
import { CAP_CORE, CAP_MAIL, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { alertPayload } from "../src/push/alert";
import { loginAnchors } from "../src/push/links";
import {
	expireLoginEmail,
	recordImportedTriage,
	runTriage,
	triageProperty,
	upsertTriage,
} from "../src/triage";
import { isEmbeddingEligible } from "../src/triage/semantic";

const own = ["owner@inbox.example"];
function msg(subject: string, text: string, type = "text/plain", from = "notify") {
	const raw = new TextEncoder().encode(
		[
			"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=service.example",
			`From: <${from}@service.example>`,
			`To: <${own[0]}>`,
			`Subject: ${subject}`,
			`Content-Type: ${type}; charset=utf-8`,
			"",
			text,
			"",
		].join("\r\n"),
	);
	const parsed = parseEmail(raw);
	return { raw, parsed, anchors: loginAnchors(raw, parsed) };
}
function save(store: Store, m: ReturnType<typeof msg>) {
	const t = runTriage(store, m.parsed, own, m.anchors);
	const id = insertEmail(store, {
		blobId: crypto.randomUUID(),
		receiptId: crypto.randomUUID(),
		parsed: m.parsed,
		receivedAt: Date.now(),
		mailboxIds: [mailboxByRole(store, "inbox") ?? ""],
		keywords: t.importance === "high" ? ["$important"] : [],
	});
	recordImportedTriage(store, id, t);
	return id;
}

describe("message treatments", () => {
	it("separates a scheduled payment from a payment failure on both processing paths", async () => {
		await runInDurableObject(namedStub(env, "treatment-pay"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const m = msg(
				"Automatic payment reminder",
				"<p>Scheduled for next week. Sign in to your account to review your payment or update your payment method.</p><p>View Account</p><p>Sent for account ACC-498172-12091-12.</p>",
				"text/html",
			);
			for (const t of [
				runTriage(store, m.parsed, own, m.anchors),
				runTriage(store, m.parsed, own, [], [], "", undefined, undefined, m.raw),
			]) {
				expect(t.importance).not.toBe("high");
				expect(t.category).not.toBe("code");
				expect(t.cards).toEqual([]);
				expect(t.facts).toEqual([]);
			}
			const failed = msg("Payment declined", "Your payment failed. Update your payment method.");
			expect(runTriage(store, failed.parsed, own)).toMatchObject({
				importance: "high",
				reason: "action required: payment failed",
				cards: [],
			});
		});
	});

	it("keeps invite status separate from authentication, exposing no private metadata", async () => {
		await runInDurableObject(namedStub(env, "treatment-calendar"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const m = msg(
				"Planning",
				"BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:Your login code is 482913\r\nEND:VEVENT\r\nEND:VCALENDAR",
				"text/calendar; method=REQUEST",
			);
			const id = store.tx(() => save(store, m));
			const t = triageProperty(store, id);
			expect(t).toMatchObject({ cards: [{ kind: "calendar" }], keyFacts: [] });
			expect(t).not.toHaveProperty("sensitive");
			expect(t).not.toHaveProperty("auth_dismissed");
			expect(store.tx(() => expireLoginEmail(store, id))).toBe(false);
			expect(
				runTriage(store, msg("Invitation: planning", "Join the call").parsed, own).cards,
			).toEqual([]);
		});
	});

	it("keeps an ambiguous credential out of all actions, routing and hosted processing", async () => {
		await runInDurableObject(namedStub(env, "treatment-private"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const m = msg(
				"Weekly news",
				"Read the highlights. ".repeat(50) +
					"\r\nYour verification code is 482913. Your verification code is 731849.",
			);
			const t = runTriage(store, m.parsed, own);
			expect(t).toMatchObject({ cards: [], facts: [], sensitive: true, needsContextual: false });
			expect(
				matchRoutingRule(
					[
						{
							id: "broad",
							name: "broad",
							enabled: true,
							onlyNewsletters: false,
							from: ["@service.example"],
							dispose: "trash",
							forwardTo: "elsewhere@office.example",
						},
					],
					m.parsed,
					t,
					null,
					own,
				),
			).toBeNull();
			const id = store.tx(() => save(store, m));
			expect(isEmbeddingEligible(store, id)).toMatchObject({
				eligible: false,
				reason: "sensitive message",
			});
			expect(store.tx(() => expireLoginEmail(store, id, true, "used"))).toBe(false);
		});
	});

	it("withholds stale sign-in actions until re-sort validates them", async () => {
		await runInDurableObject(namedStub(env, "treatment-old"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const m = msg("Your sign-in code", "Your sign-in code is 482913.");
			const id = store.tx(() => save(store, m));
			expect(alertPayload(store, id, "code")?.payload.code).toBe("482913");
			expect(alertPayload(store, id, "other")?.payload).not.toHaveProperty("code");
			store.run("UPDATE triage SET cards='[]', rules_version=1 WHERE email_id=?", id);
			expect(triageProperty(store, id)).toMatchObject({ cards: [], keyFacts: [] });
			expect(alertPayload(store, id, "code")).toBeNull();
			expect(store.tx(() => expireLoginEmail(store, id))).toBe(false);
			store.tx(() => upsertTriage(store, id, runTriage(store, m.parsed, own)));
			expect(alertPayload(store, id, "code")?.payload.code).toBe("482913");
		});
	});

	it("migrates only the last explicit owner or device decision per message", async () => {
		await runInDurableObject(namedStub(env, "treatment-upgrade"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const m = msg("Your login code", "Your login code is 482913.");
			const create = () => store.tx(() => save(store, m));
			const owner = create();
			const device = create();
			const reversed = create();
			const agent = create();
			const sql = state.storage.sql;
			sql.exec("DROP INDEX dismissed_template");
			sql.exec("ALTER TABLE triage DROP COLUMN cards");
			sql.exec("ALTER TABLE triage DROP COLUMN sensitive");
			sql.exec("ALTER TABLE triage DROP COLUMN auth_dismissed");
			const previous = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN auth_dismissed"));
			expect(previous).toBeGreaterThan(0);
			sql.exec("UPDATE _schema SET version=?", previous);
			sql.exec(
				"UPDATE triage SET facts='[]', rules_version=1, category='other', importance='normal'",
			);
			const signal = (id: string, actor: string, kind: string, at: number) =>
				sql.exec(
					"INSERT INTO triage_signal (email_id, actor, kind, at) VALUES (?,?,?,?)",
					id,
					actor,
					kind,
					at,
				);
			signal(owner, "owner", "not_a_code", 1);
			signal(owner, "agent:test", "is_a_code", 2);
			signal(owner, "device:one", "code_used", 3);
			signal(device, "owner", "is_a_code", 1);
			signal(device, "device:one", "not_a_code", 2);
			signal(reversed, "device:one", "not_a_code", 1);
			signal(reversed, "owner", "is_a_code", 1);
			signal(agent, "agent:test", "not_a_code", 1);
			migrate(state.storage);
			// Loading a legacy snapshot after migration leaves the column defaults in place.
			const restored = create();
			signal(restored, "device:one", "not_a_code", 1);
			const replay = () => runTriage(store, m.parsed, own, [], [], "", restored, undefined, m.raw);
			expect(replay()).toMatchObject({ cards: [], facts: [], sensitive: true });
			signal(restored, "owner", "is_a_code", 2);
			expect(replay().cards).toHaveLength(1);
			for (const id of [owner, device, reversed, agent]) {
				const dismissed = id === owner || id === device;
				expect(
					store.one("SELECT auth_dismissed, sensitive FROM triage WHERE email_id=?", id),
				).toEqual({ auth_dismissed: Number(dismissed), sensitive: Number(dismissed) });
				const t = runTriage(store, m.parsed, own, [], [], "", id, undefined, m.raw, "upgrade");
				store.tx(() => upsertTriage(store, id, t));
				expect(triageProperty(store, id)?.cards).toHaveLength(dismissed ? 0 : 1);
			}
			expect(runTriage(store, m.parsed, own).category).toBe("code");
		});
	});

	it("persists dismissals across re-sort and suppresses only the same sender and template", async () => {
		const stub = namedStub(env, "treatment-correction");
		const challenge = (code: string, from?: string) =>
			msg("Your login code", `Your login code is ${code}.`, "text/plain", from);
		const original = challenge("482913");
		const id = await runInDurableObject(stub, (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const id = store.tx(() => save(store, original));
			expect(triageProperty(store, id)).toMatchObject({
				cards: [{ kind: "authentication", purpose: "signIn", actions: ["copyCode"] }],
				keyFacts: [{ kind: "code", value: "482913" }],
			});
			return id;
		});
		const result = await stub.jmap(
			{
				using: [CAP_CORE, CAP_MAIL, CAP_TRIAGE],
				methodCalls: [
					[
						"TriageCorrection/set",
						{ accountId: "alex", create: { dismiss: { emailId: id, kind: "not-a-code" } } },
						"reject",
					],
				],
			},
			{ kind: "owner" },
		);
		expect(result.status).toBe(200);
		await runInDurableObject(stub, (_instance, state) => {
			const store = new Store(state.storage, "alex");
			expect(triageProperty(store, id)).toMatchObject({ cards: [], keyFacts: [] });
			expect(alertPayload(store, id, "code")).toBeNull();
			expect(store.tx(() => expireLoginEmail(store, id))).toBe(false);
			expect(store.tx(() => expireLoginEmail(store, id, true, "used"))).toBe(false);
			expect(
				store.one("SELECT 1 FROM email_keyword WHERE email_id=? AND keyword='$seen'", id),
			).toBeUndefined();
			const repeat = challenge("369148");
			expect(runTriage(store, repeat.parsed, own)).toMatchObject({
				cards: [],
				facts: [],
				sensitive: true,
			});
			expect(runTriage(store, challenge("369148", "other").parsed, own).category).toBe("code");
			expect(
				runTriage(
					store,
					msg("Your verification code", "Your verification code is 369148.").parsed,
					own,
				).category,
			).toBe("code");
			const reset = msg("Your password reset code", "Your password reset code is 482913.");
			const resetId = store.tx(() => save(store, reset));
			expect(triageProperty(store, resetId)).toMatchObject({
				cards: [{ kind: "authentication", purpose: "reset" }],
			});
			expect(store.tx(() => expireLoginEmail(store, resetId))).toBe(false);
			store.tx(() => {
				store.run("UPDATE triage_signal SET at=0 WHERE email_id=?", id);
				upsertTriage(
					store,
					id,
					runTriage(store, original.parsed, own, [], [], "", id, undefined, original.raw),
				);
			});
			expect(triageProperty(store, id)).toMatchObject({ cards: [], keyFacts: [] });
			expect(runTriage(store, repeat.parsed, own).category).toBe("code");
		});
	});
});

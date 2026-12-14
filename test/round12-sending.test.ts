// Review round 12, sending: handoff loops during a rollback, resumable idempotency handoff,
// unsent submissions handed to the target, attempts reported by a fence, fenced JMAP over HTTP,
// and agent audit rows on objects that don't write.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { namedStub } from "../src/account/stub";
import { getState, setState } from "../src/backup/journal";

type Args = Record<string, unknown>;
type Responses = [string, Args, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/audit",
];
const OWNER = { kind: "owner" } as const;
const AGENT = { kind: "agent", clientId: "c1", clientName: "Agent", tool: "t", grantId: "g-agent" };
type Sending = Map<string, { run: Promise<unknown>; attemptId: string }>;
type Internals = {
	env: Env;
	sending: Sending;
	runJob(kind: string, payload: Args): Promise<boolean | number>;
};
const internals = (i: AccountDO) => i as unknown as Internals;

async function jmap(object: string, methodCalls: unknown[], actor: Args = OWNER) {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, actor as never);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Args {
	const hit = r.find(([n, , c]) => c === id && n !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

async function boxes(object: string) {
	const r = await jmap(object, [
		["Identity/get", { accountId: "alex" }, "i"],
		["Mailbox/get", { accountId: "alex", ids: null }, "m"],
	]);
	const list = pick(r, "m").list as { id: string; role: string | null }[];
	const identities = pick(r, "i").list as { id: string; email: string }[];
	return {
		identityId: identities.find((i) => i.email === "alex@household.test")?.id as string,
		drafts: list.find((b) => b.role === "drafts")?.id as string,
	};
}

async function createDraft(object: string, subject: string): Promise<string> {
	const { drafts } = await boxes(object);
	const r = await jmap(object, [
		[
			"Email/set",
			{
				accountId: "alex",
				create: {
					a: {
						mailboxIds: { [drafts]: true },
						from: [{ email: "alex@household.test" }],
						to: [{ email: "ann@example.com" }],
						subject,
						bodyValues: { b: { value: "Hi" } },
						textBody: [{ partId: "b", type: "text/plain" }],
					},
				},
			},
			"s",
		],
	]);
	return ((pick(r, "s").created as Record<string, Args>).a as Args).id as string;
}

/** A finalized quarantined restore, ready to be activated or to take handed-off state. */
async function quarantine(name: string) {
	await runInDurableObject(namedStub(env, name), async (_i: AccountDO, state) => {
		const sql = state.storage.sql;
		setState(sql, "mode", "quarantine");
		setState(sql, "self", name);
		setState(sql, "finalized", 1);
		setState(sql, "redrive_from", Date.now());
		// A restore starts a new epoch; without one, the first read would write it.
		sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?)", `e${name}`);
	});
}

const count = (sql: SqlStorage, table: string) =>
	sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0]?.n ?? 0;

describe("agy P1-1: handoff loops", () => {
	it("fails closed when two objects are fenced to each other", async () => {
		const a = "r12-loop-a";
		const b = "r12-loop-b";
		for (const [self, other] of [
			[a, b],
			[b, a],
		] as const)
			await runInDurableObject(namedStub(env, self), async (_i: AccountDO, state) => {
				const sql = state.storage.sql;
				setState(sql, "mode", "fenced");
				setState(sql, "fenced_to", other);
			});
		await runInDurableObject(namedStub(env, a), async (instance: AccountDO) => {
			expect(await instance.grantActive("g-any")).toBe(false);
			await expect(instance.revokeGrant("g-any")).rejects.toThrow(/handoff loop/);
			await expect(
				instance.recordForward("01J00000000000000000000000", "accepted"),
			).rejects.toThrow(/handoff loop/);
		});
	});

	it("during a rollback, the object rolling back answers what its target forwards", async () => {
		const from = "r12-unfence";
		const to = "r12-unfence-next";
		await quarantine(to);
		await namedStub(env, from).fence(to, 0);
		// The target's fence back waits for a send in transport there: both are fenced to each
		// other until it ends.
		let finish = () => {};
		const stuck = new Promise<void>((resolve) => {
			finish = resolve;
		});
		await runInDurableObject(namedStub(env, to), async (instance: AccountDO) => {
			internals(instance).sending.set("s-stuck", { attemptId: "a-stuck", run: stuck });
		});
		const rolling = namedStub(env, from).unfence(from);
		for (let i = 0; i < 100; i++) {
			const fenced = await runInDurableObject(
				namedStub(env, to),
				async (_i: AccountDO, state) => getState(state.storage.sql, "fenced_to") === from,
			);
			if (fenced) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		const target = namedStub(env, to);
		expect(await target.grantActive("g-live")).toBe(true);
		await target.revokeGrant("g-during");
		expect(await target.grantActive("g-during")).toBe(false);
		expect(await namedStub(env, from).grantActive("g-live")).toBe(true);
		finish();
		await rolling;
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			expect(getState(state.storage.sql, "mode")).toBeUndefined();
			expect(await instance.grantActive("g-during")).toBe(false);
		});
		await runInDurableObject(namedStub(env, to), async (instance: AccountDO) => {
			internals(instance).sending.clear();
		});
	});
});

describe("Codex P1-6, agy P2-2: resumable idempotency handoff", () => {
	it("a fence retried after a failed batch hands over every key", async () => {
		const from = "r12-keys";
		const to = "r12-keys-next";
		await quarantine(to);
		const now = Date.now();
		await runInDurableObject(namedStub(env, to), async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES ('k-target', 's-t', 't', ?, ?)",
				now - 3 * 3_600_000,
				now - 3 * 3_600_000,
			);
		});
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			// Lexically last but oldest: a floor read again after the first batch would skip it.
			sql.exec(
				"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES ('z-old', 's-z', 't', ?, ?)",
				now - 2 * 3_600_000,
				now - 2 * 3_600_000,
			);
			for (let i = 0; i < 1_001; i++)
				sql.exec(
					"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES (?, ?, 't', ?, ?)",
					`a${String(i).padStart(4, "0")}`,
					`s${i}`,
					now,
					now,
				);
			// The second batch of keys fails.
			let batches = 0;
			const real = env.ACCOUNT;
			internals(instance).env = {
				...env,
				ACCOUNT: {
					idFromName: (n: string) => real.idFromName(n),
					get: (id: DurableObjectId) => {
						const stub = real.get(id);
						return new Proxy(stub, {
							get(t, prop) {
								if (prop === "acceptHandoffState")
									return async (s: { idempotency: unknown[] }) => {
										if (s.idempotency.length && ++batches === 2) throw new Error("lost");
										return t.acceptHandoffState(s as never);
									};
								return (...a: unknown[]) =>
									(t as unknown as Record<string, (...b: unknown[]) => unknown>)[prop as string]?.(
										...a,
									);
							},
						});
					},
				} as unknown as Env["ACCOUNT"],
			};
			await expect(instance.fence(to, 0)).rejects.toThrow(/lost/);
			internals(instance).env = env;
			await instance.fence(to, 0);
		});
		const target = namedStub(env, to);
		expect(await target.submissionForKeys(["z-old"])).toMatchObject({ submissionId: "s-z" });
		expect(await target.submissionForKeys(["a0999"])).toMatchObject({ submissionId: "s999" });
		await runInDurableObject(target, async (_i, state) => {
			expect(count(state.storage.sql, "idempotency")).toBe(1_003);
		});
	});
});

describe("Codex P1-7: unsent submissions are handed over", () => {
	it("a future send acknowledged before the fence is held on the target", async () => {
		const from = "r12-future";
		const to = "r12-future-next";
		await quarantine(to);
		const emailId = await createDraft(from, "later");
		const { identityId } = await boxes(from);
		const r = await jmap(from, [
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						s: {
							emailId,
							identityId,
							idempotencyKey: "k-future",
							envelope: {
								mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "3600" } },
								rcptTo: [{ email: "ann@example.com" }],
							},
						},
					},
				},
				"s",
			],
		]);
		const id = ((pick(r, "s").created as Record<string, Args>).s as Args).id as string;
		const result = await namedStub(env, from).fence(to, 0);
		expect(result.handedOver).toEqual([id]);
		await runInDurableObject(namedStub(env, to), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			const row = sql
				.exec<{ state: string; idempotency_key: string }>(
					"SELECT state, idempotency_key FROM outbox WHERE id = ?",
					id,
				)
				.toArray()[0];
			expect(row).toEqual({ state: "held", idempotency_key: "k-future" });
			expect(count(sql, "recipient_status")).toBe(1);
			// No send job: nothing held is released on its own.
			expect(sql.exec("SELECT 1 FROM job WHERE kind = 'send'").toArray()).toEqual([]);
			await instance.activate();
		});
		// A retry with the key is a repeat, and still pending (cancelable), not final.
		const again = await jmap(to, [
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						s: {
							emailId,
							identityId,
							idempotencyKey: "k-future",
							envelope: {
								mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "3600" } },
								rcptTo: [{ email: "ann@example.com" }],
							},
						},
					},
				},
				"s",
			],
		]);
		expect((pick(again, "s").created as Record<string, Args>).s).toMatchObject({
			id,
			undoStatus: "pending",
		});
		// A repeated fence hands the same submission over, and the target keeps its own row.
		expect((await namedStub(env, from).fence(to, 0)).handedOver).toEqual([id]);
	});
});

describe("Codex P2, agy P3-4: attempts a fence reports", () => {
	it("reports a send that entered transport during the drain and one the lease made unknown", async () => {
		const from = "r12-attempts";
		const to = "r12-attempts-next";
		await quarantine(to);
		const emailId = await createDraft(from, "now");
		const { identityId } = await boxes(from);
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			const blob = sql
				.exec<{ b: string }>("SELECT blob_id AS b FROM email WHERE id = ?", emailId)
				.toArray()[0]?.b as string;
			const envelope = JSON.stringify({
				mailFrom: { email: "alex@household.test" },
				rcptTo: [{ email: "ann@example.com" }],
			});
			sql.exec(
				`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
				VALUES ('s-drain', ?, ?, ?, ?, 't', 0, 'queued', 0)`,
				emailId,
				identityId,
				blob,
				envelope,
			);
			// Made `unknown` by the 120 s lease, but still running here.
			sql.exec(
				`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
				VALUES ('s-late', ?, ?, ?, ?, 't', 0, 'unknown', 0)`,
				emailId,
				identityId,
				blob,
				envelope,
			);
			sql.exec(
				"INSERT INTO send_attempt (id, submission_id, started_at, finished_at, result) VALUES ('a-late', 's-late', 0, 1, 'unknown')",
			);
			let finishLate = () => {};
			const late = new Promise<void>((resolve) => {
				finishLate = resolve;
			});
			internals(instance).sending.set("s-late", { attemptId: "a-late", run: late });
			// An admitted write holds the drain open while a send runs start to finish.
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered = () => {};
			const waiting = new Promise<void>((resolve) => {
				entered = resolve;
			});
			internals(instance).env = {
				...env,
				EMAIL: { send: async () => ({ messageId: "<m@example.com>" }) } as unknown as Env["EMAIL"],
				BLOBS: new Proxy(env.BLOBS, {
					get(target, prop) {
						if (prop === "put")
							return async (...a: unknown[]) => {
								entered();
								await gate;
								return (target.put as (...b: unknown[]) => unknown).apply(target, a);
							};
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				}),
			};
			const { drafts } = await boxes(from);
			const admitted = instance.jmap(
				{
					using: USING,
					methodCalls: [
						[
							"Email/set",
							{
								accountId: "alex",
								create: {
									a: {
										mailboxIds: { [drafts]: true },
										from: [{ email: "alex@household.test" }],
										to: [{ email: "ann@example.com" }],
										subject: "slow",
										bodyValues: { b: { value: "x" } },
										textBody: [{ partId: "b", type: "text/plain" }],
									},
								},
							},
							"s",
						],
					],
				},
				OWNER,
			);
			await waiting;
			const fencing = instance.fence(to, 0, 5_000);
			// Admission is closed: the send runs and finishes while the fence drains.
			await internals(instance).runJob("send", { submissionId: "s-drain" });
			expect(internals(instance).sending.has("s-drain")).toBe(false);
			release();
			await admitted;
			internals(instance).env = env;
			const { sending } = await fencing;
			const byId = Object.fromEntries(sending.map((s) => [s.submissionId, s.result]));
			expect(byId).toEqual({ "s-drain": "accepted", "s-late": "unknown" });
			finishLate();
			internals(instance).sending.clear();
		});
	});
});

describe("Codex P2: a fenced object answers JMAP with 503", () => {
	it("through the Worker", async () => {
		// The live object for HTTP requests is ACCOUNT_ID ("alex"): fenced, then rolled back.
		await quarantine("r12-http-next");
		await namedStub(env, "alex").fence("r12-http-next", 0);
		try {
			const res = await exports.default.fetch(
				new Request("https://mail.test/jmap/api", {
					method: "POST",
					headers: { authorization: "Bearer test-token", "content-type": "application/json" },
					body: JSON.stringify({
						using: USING,
						methodCalls: [["Mailbox/get", { accountId: "alex", ids: null }, "m"]],
					}),
				}),
			);
			expect(res.status).toBe(503);
			expect(((await res.json()) as Args).detail).toBe("account moved; retry");
		} finally {
			await namedStub(env, "alex").unfence("alex");
		}
	});
});

describe("agy P2-3: read-only agent requests on an object that doesn't write", () => {
	it("writes no audit, change or journal row on a quarantined object, or one fenced meanwhile", async () => {
		const q = "r12-audit-q";
		await quarantine(q);
		await runInDurableObject(namedStub(env, q), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			const before = [count(sql, "x_audit"), count(sql, "changes"), count(sql, "journal")];
			const r = await instance.jmap(
				{ using: USING, methodCalls: [["Mailbox/get", { accountId: "alex", ids: null }, "m"]] },
				AGENT as never,
			);
			expect(r.status).toBe(200);
			expect([count(sql, "x_audit"), count(sql, "changes"), count(sql, "journal")]).toEqual(before);
		});

		const from = "r12-audit";
		await quarantine("r12-audit-next");
		const emailId = await createDraft(from, "read me");
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered = () => {};
			const waiting = new Promise<void>((resolve) => {
				entered = resolve;
			});
			internals(instance).env = {
				...env,
				BLOBS: new Proxy(env.BLOBS, {
					get(target, prop) {
						if (prop === "get")
							return async (...a: unknown[]) => {
								entered();
								await gate;
								return (target.get as (...b: unknown[]) => unknown).apply(target, a);
							};
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				}),
			};
			const reading = instance.jmap(
				{
					using: USING,
					methodCalls: [
						["Email/get", { accountId: "alex", ids: [emailId], fetchAllBodyValues: true }, "g"],
					],
				},
				AGENT as never,
			);
			await waiting;
			// A read isn't admitted: the fence doesn't wait for it.
			await instance.fence("r12-audit-next", 0, 10);
			const before = [count(sql, "x_audit"), count(sql, "changes"), count(sql, "journal")];
			release();
			await reading;
			internals(instance).env = env;
			expect([count(sql, "x_audit"), count(sql, "changes"), count(sql, "journal")]).toEqual(before);
		});
	});
});

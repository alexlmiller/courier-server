// Review round 14, sending: sends bound to the handoff generation, versioned handoff progress,
// and the set-based rollback hold.
import { env, runInDurableObject } from "cloudflare:test";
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

async function submitLater(object: string, subject: string, key: string): Promise<string> {
	const emailId = await createDraft(object, subject);
	const { identityId } = await boxes(object);
	const r = await jmap(object, [
		[
			"EmailSubmission/set",
			{
				accountId: "alex",
				create: {
					s: {
						emailId,
						identityId,
						idempotencyKey: key,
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
	return ((pick(r, "s").created as Record<string, Args>).s as Args).id as string;
}

/** The submission's state and its pending send jobs on `object`. */
async function sendState(object: string, id: string) {
	return runInDurableObject(namedStub(env, object), async (_i: AccountDO, state) => {
		const sql = state.storage.sql;
		return {
			mode: getState(sql, "mode") ?? null,
			state: sql.exec<{ state: string }>("SELECT state FROM outbox WHERE id = ?", id).toArray()[0]
				?.state,
			jobs: count(
				sql,
				`job WHERE kind = 'send' AND state = 'pending' AND json_extract(payload, '$.submissionId') = '${id}'`,
			),
		};
	});
}

/** Whether `object` would send the submission on its own: live, queued, with a send job. */
const autoSends = (s: Awaited<ReturnType<typeof sendState>>) =>
	(s.mode === null || s.mode === "live") && s.state === "queued" && s.jobs > 0;
type Internals = { env: Env; runJob(kind: string, payload: Args): Promise<boolean | number> };
const internals = (i: AccountDO) => i as unknown as Internals;

describe("Codex P1-3: a send attempt is bound to the handoff generation it started in", () => {
	it("an attempt paused across fence and rollback never reaches transport", async () => {
		const from = "r14-span";
		const to = "r14-span-next";
		await quarantine(to);
		const id = await submitLater(from, "spans a rollback", "k-span");
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			sql.exec("UPDATE outbox SET send_at = 0 WHERE id = ?", id);
			const sent: unknown[] = [];
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered = () => {};
			const reading = new Promise<void>((resolve) => {
				entered = resolve;
			});
			internals(instance).env = {
				...env,
				EMAIL: {
					send: async (m: unknown) => {
						sent.push(m);
						return { messageId: "<m@example.com>" };
					},
				} as unknown as Env["EMAIL"],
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
			// The claim commits, then the snapshot read pauses.
			const run = internals(instance).runJob("send", { submissionId: id });
			await reading;
			expect(sql.exec("SELECT state FROM outbox WHERE id = ?", id).one()).toEqual({
				state: "sending",
			});
			const fenced = await instance.fence(to, 0, 0);
			expect(fenced.handedOver).toContain(id);
			expect(fenced.sending).toEqual([expect.objectContaining({ submissionId: id, result: null })]);
			// The fence's wait ran out; the rollback makes this object live again.
			const back = await instance.unfence(from);
			expect(back.handedOver).toContain(id);
			expect(getState(sql, "mode")).toBeUndefined();
			release();
			expect(await run).toBe(true);
			internals(instance).env = env;
			expect(sent).toEqual([]);
			expect(sql.exec("SELECT state FROM outbox WHERE id = ?", id).one()).toEqual({
				state: "held",
			});
			expect(
				sql.exec("SELECT result FROM send_attempt WHERE submission_id = ?", id).toArray(),
			).toEqual([{ result: "abandoned" }]);
		});
		expect(autoSends(await sendState(from, id))).toBe(false);
		expect(await sendState(to, id)).toMatchObject({ mode: "fenced", state: "held" });
	});
});

describe("Codex P1-4: a handoff generation this release didn't start hands over the whole ledger", () => {
	it("a fence retried after an older release's partial handoff sends keys below the watermark", async () => {
		const from = "r14-upgrade";
		const to = "r14-upgrade-next";
		await quarantine(to);
		const now = Date.now();
		// The older release already copied a submission: its key moved the target's newest row.
		await runInDurableObject(namedStub(env, to), async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES ('k-copied', 's-c', 't', ?, ?)",
				now,
				now,
			);
		});
		await runInDurableObject(namedStub(env, from), async (_i, state) => {
			const sql = state.storage.sql;
			sql.exec(
				"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES ('k-older', 's-o', 't', ?, ?)",
				now - 2 * 3_600_000,
				now - 2 * 3_600_000,
			);
			// Fenced by the older release: no progress mark for this generation.
			setState(sql, "mode", "fenced");
			setState(sql, "fenced_to", to);
			setState(sql, "handoff_gen", 7);
			setState(sql, "handoff_progress", null);
		});
		await namedStub(env, from).fence(to, 0);
		expect(await namedStub(env, to).submissionForKeys(["k-older"])).toMatchObject({
			submissionId: "s-o",
		});
	});
});

describe("Codex P2: rollback holds queued submissions with set-based updates", () => {
	it("every queued submission is held and only its send jobs are dropped", async () => {
		const from = "r14-rollback";
		const ids = [
			await submitLater(from, "one", "k-r1"),
			await submitLater(from, "two", "k-r2"),
			await submitLater(from, "three", "k-r3"),
		];
		await runInDurableObject(namedStub(env, from), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			// One is no longer queued: its pending job stays (its claim finds nothing to do).
			sql.exec("UPDATE outbox SET state = 'accepted' WHERE id = ?", ids[2]);
			setState(sql, "mode", "fenced");
			setState(sql, "prior_mode", null);
			setState(sql, "fenced_to", null);
			await instance.unfence(from);
		});
		expect(await sendState(from, ids[0] as string)).toEqual({ mode: null, state: "held", jobs: 0 });
		expect(await sendState(from, ids[1] as string)).toEqual({ mode: null, state: "held", jobs: 0 });
		expect(await sendState(from, ids[2] as string)).toEqual({
			mode: null,
			state: "accepted",
			jobs: 1,
		});
	});
});

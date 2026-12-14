// Review round 13, sending: the idempotency floor a handoff reads, and what a rollback holds.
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

describe("Codex P1-2: the idempotency floor is read before anything is handed over", () => {
	it("an empty target gets a 2-hour-old accepted send's key", async () => {
		const from = "r13-floor";
		const to = "r13-floor-next";
		await quarantine(to);
		const queued = await submitLater(from, "later", "k-queued");
		const old = Date.now() - 2 * 3_600_000;
		await runInDurableObject(namedStub(env, from), async (_i: AccountDO, state) => {
			state.storage.sql.exec(
				"INSERT INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES ('k-old', 's-old', 't', ?, ?)",
				old,
				old,
			);
		});
		const result = await namedStub(env, from).fence(to, 0);
		expect(result.handedOver).toEqual([queued]);
		const target = namedStub(env, to);
		expect(await target.submissionForKeys(["k-old"])).toMatchObject({ submissionId: "s-old" });
		expect(await target.submissionForKeys(["k-queued"])).toMatchObject({ submissionId: queued });
	});
});

describe("Codex P1-3: a rollback releases nothing it handed over", () => {
	it("fence -> unfence: the submission is held on both, and only the live object can send it", async () => {
		const from = "r13-roundtrip";
		const to = "r13-roundtrip-next";
		await quarantine(to);
		const id = await submitLater(from, "round trip", "k-roundtrip");
		expect(autoSends(await sendState(from, id))).toBe(true);
		expect((await namedStub(env, from).fence(to, 0)).handedOver).toEqual([id]);
		expect(await sendState(to, id)).toMatchObject({ state: "held", jobs: 0 });

		const back = await namedStub(env, from).unfence(from);
		expect(back.handedOver).toContain(id);
		const old = await sendState(from, id);
		const target = await sendState(to, id);
		expect(old).toEqual({ mode: null, state: "held", jobs: 0 });
		expect(target).toMatchObject({ mode: "fenced", state: "held" });
		expect([old, target].filter(autoSends)).toEqual([]);
		// The live object is the one that can act on it: the owner decides there.
		const r = await jmap(from, [
			[
				"EmailSubmission/set",
				{ accountId: "alex", update: { [id]: { undoStatus: "canceled" } } },
				"c",
			],
		]);
		expect(pick(r, "c").updated).toEqual({ [id]: null });
	});

	it("a send the target canceled before the rollback is not sent by the predecessor", async () => {
		const from = "r13-canceled";
		const to = "r13-canceled-next";
		await quarantine(to);
		const id = await submitLater(from, "canceled there", "k-canceled");
		await namedStub(env, from).fence(to, 0);
		await runInDurableObject(namedStub(env, to), async (instance: AccountDO) => {
			await instance.activate();
		});
		const cancel = await jmap(to, [
			[
				"EmailSubmission/set",
				{ accountId: "alex", update: { [id]: { undoStatus: "canceled" } } },
				"c",
			],
		]);
		expect(pick(cancel, "c").updated).toEqual({ [id]: null });
		const back = await namedStub(env, from).unfence(from);
		expect(back.handedOver).not.toContain(id);
		const old = await sendState(from, id);
		expect(old).toEqual({ mode: null, state: "held", jobs: 0 });
		expect(autoSends(old)).toBe(false);
	});
});

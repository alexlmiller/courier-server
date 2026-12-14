// Regression tests for the round-9 review: backup, restore, migrations, GC, receipts.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO, ReceiptRecord } from "../src/account/AccountDO";
import { rawKey, receiptKey } from "../src/account/blobs";
import { MIGRATIONS } from "../src/account/migrations";
import { runSend } from "../src/account/outbound";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { checkpointPrefix, loadCheckpoint, wipe } from "../src/backup/checkpoint";
import { applyJournal, getState, journalKey, setState, shipJournal } from "../src/backup/journal";
import { pruneBackups } from "../src/backup/retention";
import { HMAC_SINCE_KEY, recordCutover, sign } from "../src/backup/sign";
import { acceptMessage, MAX_AUTH_RESULTS } from "../src/ingest/accept";
import { parseEmail } from "../src/mailcore";
import { sha256Hex, ulid } from "../src/util/ids";

const DAY = 86_400_000;
const KEY = "round-9-test-key";
/** SHA-256 of "[]\n", a page with no columns and no rows. */
const EMPTY_PAGE_SHA = await sha256Hex(new TextEncoder().encode("[]\n"));

type Internals = {
	env: Env;
	bootstrap(): void;
	resumeJobs(): void;
	reindex(after: number, tries?: number): Promise<void>;
};
const internals = (i: AccountDO) => i as unknown as Internals;

function message(id: string): Uint8Array {
	return new TextEncoder().encode(
		[
			"From: Ann <ann@example.com>",
			"To: alex@household.test",
			`Subject: round 9 ${id}`,
			`Message-ID: <${id}@example.com>`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			"body",
			"",
		].join("\r\n"),
	);
}

/** A receipt whose raw message and record are in R2, as acceptMessage leaves them. */
async function stored(id: string, receivedAt = Date.now(), forwardTo: string | null = null) {
	const bytes = message(id);
	const receiptId = ulid(receivedAt);
	const record: ReceiptRecord = {
		receiptId,
		accountId: env.ACCOUNT_ID,
		receivedAt,
		mailFrom: "ann@example.com",
		rcptTo: "alex@household.test",
		source: "test",
		rawKey: rawKey(receiptId),
		size: bytes.length,
		sha256: await sha256Hex(bytes),
		authResults: null,
		forwardTo,
	};
	await env.BLOBS.put(rawKey(receiptId), bytes);
	await env.BLOBS.put(receiptKey(receiptId), JSON.stringify(record));
	return { record, bytes };
}

async function putManifest(
	epoch: string,
	id: number,
	createdAt: number,
	o: { key?: string; files?: string[] } = {},
): Promise<void> {
	const prefix = checkpointPrefix(epoch, id);
	await env.BLOBS.put(`${prefix}meta.00000.jsonl`, "[]\n");
	const key = `${prefix}manifest.json`;
	const bytes = new TextEncoder().encode(
		JSON.stringify({
			format: 1,
			accountId: env.ACCOUNT_ID,
			epoch,
			schemaVersion: 1,
			journalId: id,
			createdAt: new Date(createdAt).toISOString(),
			files: (o.files ?? [`${prefix}meta.00000.jsonl`]).map((k) => ({
				key: k,
				table: "meta",
				rows: 0,
				sha256: EMPTY_PAGE_SHA,
			})),
		}),
	);
	await env.BLOBS.put(key, bytes, { customMetadata: await sign(o.key, key, bytes) });
}

async function ckptIds(epoch: string): Promise<number[]> {
	const listed = await env.BLOBS.list({ prefix: `ckpt/${epoch}/`, delimiter: "/" });
	return listed.delimitedPrefixes
		.map((p) => Number(/\/(\d{12})\/$/.exec(p)?.[1]))
		.sort((a, b) => a - b);
}

describe("P1-2: WebAuthn tables in old backups and across handoffs", () => {
	it("loads a schema-19 checkpoint and journal with passkey and challenge rows", async () => {
		const prefix = checkpointPrefix("r9legacy", 1);
		const manifest = {
			format: 1 as const,
			accountId: env.ACCOUNT_ID,
			epoch: "r9legacy",
			schemaVersion: 19,
			journalId: 1,
			createdAt: new Date().toISOString(),
			files: ["webauthn_challenge", "passkey"].map((table) => ({
				key: `${prefix}${table}.00000.jsonl`,
				table,
				rows: 1,
				sha256: "unread",
			})),
		};
		const line = JSON.stringify([
			2,
			"INSERT INTO webauthn_challenge (challenge, purpose, expires_at) VALUES (?, ?, ?)",
			["c", "register", 1],
			1,
		]);
		const bytes = new TextEncoder().encode(`${line}\n`);
		await env.BLOBS.put(journalKey("r9legacy", 2, 2), bytes, {
			customMetadata: { sha256: await sha256Hex(bytes) },
		});
		await runInDurableObject(namedStub(env, "r9-legacy"), async (_i, state) => {
			await loadCheckpoint(state.storage, env.BLOBS, manifest, MIGRATIONS.length, env.ACCOUNT_ID);
			const r = await applyJournal(state.storage, env.BLOBS, "r9legacy", 1);
			expect(r.applied).toBe(2);
			expect(state.storage.sql.exec("SELECT 1 FROM webauthn_challenge").toArray()).toEqual([]);
		});
	});

	it("wipe() clears passkeys and challenges; fence() clears challenges", async () => {
		await runInDurableObject(namedStub(env, "r9-webauthn"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			sql.exec(
				"INSERT INTO passkey (id, public_key, alg, name, created_at) VALUES ('p', 'k', -7, 'n', 1)",
			);
			await instance.passkeyChallenge("register");
			expect(sql.exec("SELECT 1 FROM webauthn_challenge").toArray()).toHaveLength(1);
			await instance.fence("r9-webauthn-next");
			expect(sql.exec("SELECT 1 FROM webauthn_challenge").toArray()).toEqual([]);
			// A rollback keeps the owner's passkeys.
			expect(sql.exec("SELECT 1 FROM passkey").toArray()).toHaveLength(1);
			wipe(state.storage);
			expect(sql.exec("SELECT 1 FROM passkey").toArray()).toEqual([]);
		});
	});
});

describe("P1-3 and P1-5: activation", () => {
	it("re-drives from the boundary finalize recorded, whatever was handed over since", async () => {
		const early = await stored("r9-early", Date.now() - 2 * 60_000);
		await runInDurableObject(namedStub(env, "r9-activate"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			setState(sql, "mode", "quarantine");
			setState(sql, "self", "r9-activate");
			setState(sql, "finalized", 1);
			setState(sql, "redrive_from", Date.now() - 10 * 60_000);
			// Handed over after the fence, received "later": it used to move the scan past `early`.
			const late = await stored("r9-late", Date.now() + 3 * 60 * 60_000);
			await instance.acceptHandoff(late.record);
			const r = await instance.activate();
			expect(r.redriven).toContain(early.record.receiptId);
		});
	});

	it("doesn't go live when a rollback ran while it re-drove", async () => {
		await runInDurableObject(namedStub(env, "r9-race"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			setState(sql, "mode", "quarantine");
			setState(sql, "self", "r9-race");
			setState(sql, "finalized", 1);
			setState(sql, "redrive_from", Date.now());
			const activation = instance.activate();
			// Settles before the rollback below returns (the fence hands state over first).
			activation.catch(() => {});
			// Fenced and returned to quarantine while activation awaited R2.
			await instance.fence("r9-race-other");
			await instance.unfence("r9-race");
			expect(getState(sql, "mode")).toBe("quarantine");
			await expect(activation).rejects.toThrow(/rolled back/);
			expect(getState(sql, "mode")).toBe("quarantine");
		});
	});
});

describe("P1-4: a send claimed before the fence", () => {
	it("goes back to queued without reaching the transport", async () => {
		const object = "r9-fenced-send";
		const stub = namedStub(env, object);
		const call = async (methodCalls: unknown[]) =>
			JSON.parse(
				(
					await stub.jmap(
						{
							using: [
								"urn:ietf:params:jmap:core",
								"urn:ietf:params:jmap:mail",
								"urn:ietf:params:jmap:submission",
							],
							methodCalls,
						},
						{ kind: "owner" },
					)
				).body,
			).methodResponses as [string, Record<string, unknown>, string][];
		const setup = await call([
			["Identity/get", { accountId: "alex" }, "i"],
			["Mailbox/get", { accountId: "alex", ids: null }, "m"],
		]);
		const identityId = ((setup[0]?.[1].list ?? []) as { id: string; email: string }[]).find(
			(i) => i.email === "alex@household.test",
		)?.id;
		const drafts = ((setup[1]?.[1].list ?? []) as { id: string; role: string }[]).find(
			(b) => b.role === "drafts",
		)?.id as string;
		const r = await call([
			[
				"Email/set",
				{
					accountId: "alex",
					create: {
						a: {
							mailboxIds: { [drafts]: true },
							keywords: { $draft: true },
							from: [{ email: "alex@household.test" }],
							to: [{ email: "ann@example.com" }],
							subject: "fenced",
							bodyValues: { b: { value: "Hi" } },
							textBody: [{ partId: "b", type: "text/plain" }],
						},
					},
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{ accountId: "alex", create: { a: { identityId, emailId: "#a" } } },
				"s",
			],
		]);
		const id = ((r[1]?.[1].created ?? {}) as Record<string, { id: string }>).a?.id as string;
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.run("UPDATE outbox SET state = 'queued' WHERE id = ?", id);
			const sent: unknown[] = [];
			const email = {
				send: async (m: unknown) => {
					sent.push(m);
					return { messageId: "<x@cf>" };
				},
			} as unknown as SendEmail;
			const out = await runSend(
				{ store, bucket: env.BLOBS, email, sendEnabled: true, owned: () => false },
				id,
			);
			expect(typeof out).toBe("number");
			expect(sent).toEqual([]);
			expect(store.one("SELECT state FROM outbox WHERE id = ?", id)).toEqual({ state: "queued" });
			expect(
				store.one(
					"SELECT result FROM send_attempt WHERE submission_id = ? ORDER BY started_at",
					id,
				),
			).toEqual({ result: "abandoned" });
		});
	});
});

describe("P1-11 and P2: retention", () => {
	it("trusts only a verified manifest as the anchor", async () => {
		const now = Date.now();
		await putManifest("r9sig", 10, now - 50 * DAY, { key: KEY });
		// Unsigned while the key is set: incomplete, so it can't justify deleting 10.
		await putManifest("r9sig", 20, now - 40 * DAY);
		// Signed, but names a file that isn't there.
		await putManifest("r9sig", 30, now - 38 * DAY, {
			key: KEY,
			files: [`${checkpointPrefix("r9sig", 30)}missing.00000.jsonl`],
		});
		const r = await pruneBackups(env.BLOBS, "r9sig", now, undefined, KEY);
		expect(r.floor).toBe(10);
		expect(await ckptIds("r9sig")).toEqual([10, 20, 30]);
	});

	it("deletes from the oldest within its budget instead of spending it on reads", async () => {
		const now = Date.now();
		for (let id = 1; id <= 30; id++) await putManifest("r9many", id, now - (100 - id) * DAY);
		const r = await pruneBackups(env.BLOBS, "r9many", now, 10);
		expect(r).toMatchObject({ partial: true, floor: null });
		expect(r.deletedCheckpoints).toBeGreaterThan(0);
		const left = await ckptIds("r9many");
		expect(left[0]).toBe(r.deletedCheckpoints + 1);
		// The next passes finish it.
		for (let i = 0; i < 20 && (await ckptIds("r9many")).length > 1; i++)
			await pruneBackups(env.BLOBS, "r9many", now, 20);
		expect(await ckptIds("r9many")).toEqual([30]);
	});
});

describe("P2: signing cutover", () => {
	it("replays unsigned files up to the recorded watermark, and nothing unsigned after it", async () => {
		const epoch = "r9hmac";
		let cut = 0;
		await runInDurableObject(namedStub(env, "r9-hmac-live"), async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.tx(() => store.setMeta("k1", "before"));
			cut = (await shipJournal(state.storage, env.BLOBS, epoch)).shipped;
			await recordCutover(env.BLOBS, KEY, epoch, cut);
			// Written once: a later call doesn't move it.
			await recordCutover(env.BLOBS, KEY, epoch, cut + 100);
			store.tx(() => store.setMeta("k2", "after"));
			await shipJournal(state.storage, env.BLOBS, epoch, KEY);
		});
		expect(JSON.parse((await (await env.BLOBS.get(HMAC_SINCE_KEY))?.text()) as string)).toEqual({
			epoch,
			journalId: cut,
		});
		let applied = 0;
		await runInDurableObject(namedStub(env, "r9-hmac-replica"), async (_i, state) => {
			applied = (await applyJournal(state.storage, env.BLOBS, epoch, 0, undefined, KEY)).applied;
			expect(
				state.storage.sql.exec("SELECT value FROM meta WHERE key = 'k2'").toArray()[0],
			).toEqual({ value: "after" });
		});
		await runInDurableObject(namedStub(env, "r9-hmac-live"), async (_i, state) => {
			new Store(state.storage, env.ACCOUNT_ID).tx(() =>
				new Store(state.storage, env.ACCOUNT_ID).setMeta("k3", "unsigned"),
			);
			await shipJournal(state.storage, env.BLOBS, epoch);
		});
		await runInDurableObject(namedStub(env, "r9-hmac-replica"), async (_i, state) => {
			await expect(
				applyJournal(state.storage, env.BLOBS, epoch, applied, undefined, KEY),
			).rejects.toThrow(/not signed/);
		});
	});
});

describe("P2: receipts", () => {
	it("keeps a forward outcome that arrives before its receipt", async () => {
		await runInDurableObject(namedStub(env, "r9-forward"), async (instance: AccountDO, state) => {
			const { record } = await stored("r9-fwd", Date.now(), "gmail@example.com");
			await instance.recordForward(record.receiptId, "failed");
			await instance.acceptHandoff(record);
			const sql = state.storage.sql;
			expect(
				sql.exec("SELECT forward_state FROM receipt WHERE id = ?", record.receiptId).toArray()[0],
			).toEqual({ forward_state: "failed" });
			expect(sql.exec("SELECT 1 FROM meta WHERE key LIKE 'forward_outcome:%'").toArray()).toEqual(
				[],
			);
		});
	});

	it("counts a sweep only when the queue took the receipt", async () => {
		await runInDurableObject(namedStub(env, "r9-sweep"), async (instance: AccountDO, state) => {
			const { record } = await stored("r9-sweep", Date.now() - 20 * 60_000);
			await instance.acceptHandoff(record);
			const own = internals(instance);
			const real = own.env;
			own.env = {
				...real,
				INGEST_QUEUE: {
					send: async () => {
						throw new Error("queue down");
					},
				} as unknown as Queue,
			};
			try {
				expect((await instance.tick()).requeued).toBe(0);
			} finally {
				own.env = real;
			}
			expect(
				state.storage.sql
					.exec("SELECT sweeps FROM receipt WHERE id = ?", record.receiptId)
					.toArray()[0],
			).toEqual({ sweeps: 0 });
		});
	});

	it("caps the stored Authentication-Results", async () => {
		const r = await acceptMessage(env, message("r9-auth"), {
			mailFrom: "ann@example.com",
			rcptTo: "alex@household.test",
			source: "test",
			authResults: "x".repeat(10_000),
			forwardTo: null,
		});
		expect(r.authResults).toHaveLength(MAX_AUTH_RESULTS);
	});
});

describe("P2: reindex", () => {
	it("retries a failed R2 read and never indexes a destroyed email", async () => {
		await runInDurableObject(namedStub(env, "r9-reindex"), async (instance: AccountDO, state) => {
			const { record, bytes } = await stored("r9-reindex");
			await instance.acceptHandoff(record);
			await instance.ingest(record.receiptId, parseEmail(bytes));
			const sql = state.storage.sql;
			const count = () =>
				sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM email_fts").toArray()[0]?.n;
			sql.exec("DELETE FROM email_fts");
			sql.exec("DELETE FROM job WHERE kind = 'reindex'");
			const own = internals(instance);
			const real = own.env;
			const failing = new Proxy(real.BLOBS, {
				get(target, prop) {
					if (prop === "get")
						return async () => {
							throw new Error("R2 timeout");
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			own.env = { ...real, BLOBS: failing };
			try {
				await own.reindex(0);
			} finally {
				own.env = real;
			}
			expect(count()).toBe(0);
			const job = sql
				.exec<{ payload: string }>("SELECT payload FROM job WHERE kind = 'reindex'")
				.toArray()[0];
			expect(JSON.parse(job?.payload as string)).toEqual({ after: 0, tries: 1 });

			// The email is destroyed while R2 answers.
			const destroying = new Proxy(real.BLOBS, {
				get(target, prop) {
					if (prop === "get")
						return async (key: string) => {
							sql.exec("DELETE FROM email");
							return target.get(key);
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			own.env = { ...real, BLOBS: destroying };
			try {
				await own.reindex(0);
			} finally {
				own.env = real;
			}
			expect(count()).toBe(0);
		});
	});
});

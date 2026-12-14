// Regression tests for the round-5 review (Codex and Antigravity, server at c4082a1). Each block
// names the finding.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { awaitDelete, beginDelete, blobIdFor, putBlob, writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { sendAlert } from "../src/alert";
import { checkpointPrefix } from "../src/backup/checkpoint";
import { journaledTable, replayable, UnattributedWrite } from "../src/backup/journal";
import { parseXml } from "../src/dav/xml";
import { findObjects, writeObject } from "../src/jmap/objects";
import { guarded, icalExpand, instanceForTest, parseEmail } from "../src/mailcore";
import { isCode } from "../src/push/policy";
import { clearAnswered } from "../src/triage";
import { classify, keyFacts, type RuleInput, replyAsk } from "../src/triage/rules";

const DAY = 86_400_000;
const ORIGIN = "https://mail.test";

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}
type Responses = [string, Record<string, unknown>, string][];

async function api(using: string[], methodCalls: unknown[]): Promise<Responses> {
	const res = await fetch("/jmap/api", {
		method: "POST",
		headers: { authorization: "Bearer test-token", "content-type": "application/json" },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", ...using], methodCalls }),
	});
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function mime(headers: string[], body: string): Uint8Array {
	return new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${body}\r\n`);
}

function input(headers: string[], body: string, o: Partial<RuleInput> = {}): RuleInput {
	return {
		parsed: parseEmail(mime(headers, body)),
		authFrom: null,
		contact: false,
		override: null,
		...o,
	};
}

function ms(f: () => unknown): number {
	const t = performance.now();
	f();
	return performance.now() - t;
}

describe("P1-1: __proto__ keys reach validation", () => {
	it("refuses a __proto__ property instead of promoting it to the prototype", async () => {
		// JSON keeps "__proto__" as an own key; the server must too.
		const body = `{"using":["urn:ietf:params:jmap:core","https://alexmiller.net/jmap/settings"],"methodCalls":[["Setting/set",{"accountId":"alex","create":{"c1":{"key":"r5.proto","value":1,"__proto__":{"key":"r5.evil"}}}},"s"]]}`;
		const res = await fetch("/jmap/api", {
			method: "POST",
			headers: { authorization: "Bearer test-token", "content-type": "application/json" },
			body,
		});
		const r = ((await res.json()) as { methodResponses: Responses }).methodResponses;
		const notCreated = r[0]?.[1].notCreated as Record<string, { properties?: string[] }>;
		expect(notCreated.c1?.properties).toContain("__proto__");
	});
});

describe("P1-2: journal writes are attributed or refused", () => {
	it("refuses schema-qualified, quoted and CTE writes", () => {
		for (const q of [
			"UPDATE main.email SET subject = 'x'",
			'DELETE FROM "_schema"',
			"INSERT INTO main.backup_state (key, value) VALUES ('a', 'b')",
			"WITH x AS (SELECT 1) DELETE FROM email",
		]) {
			expect(() => journaledTable(q)).toThrow(UnattributedWrite);
			expect(replayable(q)).toBe(false);
		}
		expect(journaledTable("UPDATE email SET subject = ?")).toBe(true);
		expect(journaledTable("DELETE FROM mailbox_thread")).toBe(false);
		expect(journaledTable("SELECT 1")).toBe(false);
	});
});

describe("P1 (Codex 6): a WASM trap gets a new instance", () => {
	it("drops the generated loader's cached instance", () => {
		const before = instanceForTest();
		expect(() =>
			guarded(() => {
				throw new WebAssembly.RuntimeError("synthetic trap");
			}),
		).toThrow(WebAssembly.RuntimeError);
		const after = instanceForTest();
		expect(after).not.toBe(before);
		expect(parseEmail(mime(["Subject: still works"], "x")).subject).toBe("still works");
	});
});

describe("P1 (Codex 5): RDATE expansion is linear", () => {
	it("expands 4,000 RDATE periods quickly", () => {
		const lines = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:r5",
			"DTSTAMP:20260101T000000Z",
		];
		lines.push("DTSTART:20270101T090000Z", "DURATION:PT1H");
		for (let i = 0; i < 4000; i++) {
			const d = new Date(Date.UTC(2027, 0, 2) + i * DAY)
				.toISOString()
				.slice(0, 10)
				.replace(/-/g, "");
			lines.push(`RDATE;VALUE=PERIOD:${d}T090000Z/PT30M`);
		}
		lines.push("END:VEVENT", "END:VCALENDAR", "");
		const ics = lines.join("\r\n");
		let n = 0;
		const t = ms(() => {
			n = icalExpand(ics, Date.UTC(2027, 0, 1), Date.UTC(2040, 0, 1)).instances.length;
		});
		expect(n).toBe(4001);
		// Before the fix: about 1.7 s.
		expect(t).toBeLessThan(500);
	});
});

describe("P1-3/P1-4: triage rules are bounded and need an authenticated sender", () => {
	it("stays fast on hostile subjects and bodies", () => {
		const subject = `Subject: code ${"A1-".repeat(5000)}`;
		const body = `order ${"#".repeat(20000)} total ${"$1".repeat(10000)}`;
		const i = input(["From: <a@x.example>", subject], body, { authFrom: "a@x.example" });
		expect(i.parsed.subject?.length).toBeLessThanOrEqual(2048);
		expect(ms(() => classify(i))).toBeLessThan(100);
		expect(ms(() => keyFacts(i.parsed, "a@x.example"))).toBeLessThan(100);
		const grafana = input(
			["From: <alerts@grafana.net>", `Subject: [FIRING:1] ${"a ".repeat(1000)}`],
			"x",
			{ authFrom: "alerts@grafana.net" },
		);
		expect(ms(() => classify(grafana))).toBeLessThan(50);
	});

	it("treats a year as no code and forged mail as no code or alert", () => {
		expect(isCode(parseEmail(mime(["Subject: Your security report for 2026"], "x")))).toBe(false);
		expect(isCode(parseEmail(mime(["Subject: Your verification code: 4821"], "x")))).toBe(true);
		const code = ["From: <a@bank.example>", "Subject: Your code is 552211"];
		expect(classify(input(code, "x")).category).not.toBe("code");
		expect(keyFacts(parseEmail(mime(code, "x")), null)).toEqual([]);
		const alert = ["From: <x@evil.example>", "Subject: [FIRING:1] HighCPU"];
		expect(classify(input(alert, "x", { authFrom: "x@evil.example" })).category).not.toBe("dev");
		expect(
			classify(input(alert, "x", { authFrom: "x@evil.example", alertSender: true })),
		).toMatchObject({ category: "dev", reason: "alert firing" });
	});

	it("doesn't read a URL's query string as a question", () => {
		const own = ["alex@household.test"];
		const h = ["From: <ann@example.com>", "To: <alex@household.test>", "Subject: link"];
		expect(
			replyAsk(
				input(h, "Here it is https://x.example/a?b=c", { authFrom: "ann@example.com" }),
				own,
			),
		).toBeNull();
		expect(
			replyAsk(
				input(h, "Your sign-in code is 552211. Did it work?", { authFrom: "ann@example.com" }),
				own,
			),
		).toBeNull();
	});
});

describe("P1-8: GC and writers of the same key are serialized", () => {
	const bucket = () => {
		const puts: string[] = [];
		return {
			puts,
			b: { put: async (k: string) => void puts.push(k) } as unknown as R2Bucket,
		};
	};

	it("holds a write until the delete ends, and skips a key being written", async () => {
		const bytes = new TextEncoder().encode(`race ${Date.now()}`);
		const blobId = await blobIdFor(bytes);
		const key = `blob/${blobId.slice(1)}`;
		const release = beginDelete(key);
		expect(release).not.toBeNull();
		const { b, puts } = bucket();
		const write = putBlob(b, blobId, bytes);
		await new Promise((r) => setTimeout(r, 10));
		expect(puts).toEqual([]);
		release?.();
		await write;
		expect(puts).toEqual([key]);

		// While a write is in flight, GC can't start a delete of the key.
		let finish = () => {};
		const slow = {
			put: () =>
				new Promise<void>((r) => {
					finish = r;
				}),
		} as unknown as R2Bucket;
		const inFlight = putBlob(slow, blobId, bytes);
		await new Promise((r) => setTimeout(r, 0));
		expect(beginDelete(key)).toBeNull();
		finish();
		await inFlight;
		const again = beginDelete(key);
		expect(again).not.toBeNull();
		again?.();
		await awaitDelete(key);
	});

	it("refuses Email/import of a blob no row names", async () => {
		const blobId = await writeBlob(env.BLOBS, mime(["Subject: orphan"], "x"));
		const r = await api(
			["urn:ietf:params:jmap:mail"],
			[
				["Mailbox/get", { accountId: "alex", ids: null, properties: ["role"] }, "m"],
				[
					"Email/import",
					{
						accountId: "alex",
						emails: { i: { blobId, mailboxIds: {}, keywords: {} } },
					},
					"i",
				],
			],
		);
		const notCreated = r[1]?.[1].notCreated as Record<string, { type: string }>;
		expect(notCreated.i?.type).toBe("blobNotFound");
	});
});

describe("P1-9: GC moves past kept rows", () => {
	beforeEach(async () => {
		for (const prefix of ["ckpt/", "journal/"]) {
			const listed = (await env.BLOBS.list({ prefix })).objects.map((o) => o.key);
			if (listed.length) await env.BLOBS.delete(listed);
		}
	});

	it("re-checks an open forward in a day and drops a resolved unknown one", async () => {
		const stub = namedStub(env, "r5-gc");
		const now = Date.now();
		const open = "01KR5OPEN0000000000000000A";
		const resolved = "01KR5RES00000000000000000A";
		for (const id of [open, resolved]) await env.BLOBS.put(`raw/${id}`, "raw");
		const epoch = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			for (const [id, resolvedAt] of [
				[open, null],
				[resolved, now],
			] as const) {
				store.run(
					`INSERT INTO receipt (id, received_at, mail_from, rcpt_to, source, size, sha256, status, forward_to, forward_state, forward_resolved_at, updated_at)
					VALUES (?, ?, 'a@x', '[]', 'email', 1, 'x', 'stored', 'g@x', 'unknown', ?, ?)`,
					id,
					now,
					resolvedAt,
					now,
				);
				store.run(
					"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, 0)",
					`r${id.toLowerCase()}`,
					now - 40 * DAY,
				);
			}
			return store.epoch();
		});
		const prefix = checkpointPrefix(epoch, 1);
		await env.BLOBS.put(`${prefix}meta.00000.jsonl`, "[]\n");
		await env.BLOBS.put(
			`${prefix}manifest.json`,
			// Retention trusts only a manifest a restore would accept.
			JSON.stringify({
				format: 1,
				accountId: env.ACCOUNT_ID,
				epoch,
				schemaVersion: 1,
				journalId: 1,
				createdAt: new Date(now - 36 * DAY).toISOString(),
				files: [],
			}),
		);
		// The R2 objects were written just now, so pretend the run is far later.
		const later = now + 40 * DAY;
		const r = await stub.gc(later);
		expect(r.kept).toBe(1);
		expect(r.deleted).toEqual([`r${resolved.toLowerCase()}`]);
		await runInDurableObject(stub, async (_i, state) => {
			const row = state.storage.sql
				.exec<{ since: number }>(
					"SELECT since FROM gc_candidate WHERE blob_id = ?",
					`r${open.toLowerCase()}`,
				)
				.toArray()[0];
			expect(row?.since).toBe(later - 35 * DAY + DAY);
		});
	});
});

describe("P1-6: an accepted reply clears the ask it answers", () => {
	it("clears asks that arrived before the submission, not later ones", async () => {
		await runInDurableObject(namedStub(env, "r5-reply"), async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			const email = (id: string, thread: string, at: number) =>
				store.run(
					"INSERT INTO email (id, blob_id, thread_id, size, received_at, parsed) VALUES (?, 'b', ?, 1, ?, '{}')",
					id,
					thread,
					at,
				);
			email("e-old", "t-old", 1000);
			email("e-new", "t-new", 3000);
			for (const [id, t, e] of [
				["y1", "t-old", "e-old"],
				["y2", "t-new", "e-new"],
			] as const)
				writeObject(
					store,
					"ReplyOwed",
					{ id, threadId: t, emailId: e, ask: "?", source: "inferred" },
					"c",
				);
			clearAnswered(store, "t-old", 2000);
			clearAnswered(store, "t-new", 2000);
			expect(findObjects(store, "ReplyOwed", "threadId", "t-old")).toEqual([]);
			expect(findObjects(store, "ReplyOwed", "threadId", "t-new")).toHaveLength(1);
		});
	});
});

describe("P1-7 / P2-5: bounded object reads", () => {
	it("refuses a /get of more than maxObjectsInGet objects", async () => {
		const cap = ["https://alexmiller.net/jmap/settings"];
		for (let batch = 0; batch < 3; batch++) {
			const create = Object.fromEntries(
				Array.from({ length: 200 }, (_, i) => [
					`c${i}`,
					{ key: `r5.bulk.${batch}.${i}`, value: i },
				]),
			);
			await api(cap, [["Setting/set", { accountId: "alex", create }, "s"]]);
		}
		const r = await api(cap, [["Setting/get", { accountId: "alex", ids: null }, "g"]]);
		expect(r[0]?.[0]).toBe("error");
		expect(r[0]?.[1].type).toBe("requestTooLarge");
	});

	it("refuses an undoStatus filter naming a prototype key", async () => {
		const r = await api(
			["urn:ietf:params:jmap:submission"],
			[
				[
					"EmailSubmission/query",
					{ accountId: "alex", filter: { undoStatus: "constructor" } },
					"q",
				],
			],
		);
		expect(r[0]?.[0]).toBe("error");
		expect(r[0]?.[1].type).toBe("invalidArguments");
	});
});

describe("P2-2: XML attributes parse in linear time", () => {
	it("parses 30,000 attributes quickly", () => {
		const attrs = Array.from({ length: 30_000 }, (_, i) => `a${i}="v"`).join(" ");
		const xml = `<d:prop xmlns:d="DAV:" ${attrs}/>`;
		expect(ms(() => parseXml(xml))).toBeLessThan(200);
	});
});

describe("P2-3: alert webhook", () => {
	it("sends only over https and doesn't follow redirects", async () => {
		const seen: RequestInit[] = [];
		const fetcher = (async (_u: string, init: RequestInit) => {
			seen.push(init);
			return new Response(null, { status: 302, headers: { location: "https://elsewhere" } });
		}) as unknown as typeof globalThis.fetch;
		const base = { ...env, ALERT_WEBHOOK_TOKEN: "t" };
		expect(
			await sendAlert({ ...base, ALERT_WEBHOOK_URL: "http://hook.example" } as Env, "x", fetcher),
		).toBe(false);
		expect(seen).toEqual([]);
		expect(
			await sendAlert({ ...base, ALERT_WEBHOOK_URL: "https://hook.example" } as Env, "x", fetcher),
		).toBe(false);
		expect(seen[0]?.redirect).toBe("manual");
	});
});

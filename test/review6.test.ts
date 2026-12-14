// Regression tests for the round-6 review (Codex and Antigravity, PR 21 at a5a16d3).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { JOURNALED, journaledTable, replayable, UNJOURNALED } from "../src/backup/journal";
import { parseXml } from "../src/dav/xml";
import { parseEmail } from "../src/mailcore";
import { alertReason } from "../src/push/policy";
import { injectPixel, pixelUrl, trackingFetch, trackingHost } from "../src/tracking";
import { classify, keyFacts, type RuleInput } from "../src/triage/rules";

type Responses = [string, Record<string, unknown>, string][];
const KEY = "test-tracking-key";

async function api(using: string[], methodCalls: unknown[]): Promise<Responses> {
	const res = await exports.default.fetch(
		new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: { authorization: "Bearer test-token", "content-type": "application/json" },
			body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", ...using], methodCalls }),
		}),
	);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function mime(headers: string[], body: string): Uint8Array {
	return new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${body}\r\n`);
}

describe("P1-1: journal writes name an allowlisted bare table", () => {
	it("refuses whitespace-qualified and commented targets", () => {
		for (const q of [
			"DELETE FROM main . backup_state",
			"UPDATE main\n.\n_schema SET version = 0",
			"DELETE FROM email /* x */ WHERE 1",
			"INSERT INTO no_such_table (a) VALUES (1)",
		]) {
			expect(() => journaledTable(q)).toThrow();
			expect(replayable(q)).toBe(false);
		}
		expect(replayable("DELETE FROM backup_state")).toBe(false);
		expect(replayable("UPDATE email SET subject = ? WHERE id = ?")).toBe(true);
	});

	it("lists every table of the schema", async () => {
		await runInDurableObject(namedStub(env, "r6-schema"), async (_i, state) => {
			migrate(state.storage);
			const tables = state.storage.sql
				.exec<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'email_fts%'",
				)
				.toArray()
				.map((r) => r.name);
			const unlisted = tables.filter((t) => !JOURNALED.has(t) && !UNJOURNALED.has(t));
			expect(unlisted).toEqual([]);
		});
	});
});

describe("P1-2/P2-2: tracking edge", () => {
	const ctx = () => {
		const waits: Promise<unknown>[] = [];
		return {
			waits,
			ctx: { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext,
		};
	};

	it("ignores expired URLs, HEAD and repeats within the cooldown", async () => {
		const host = trackingHost(env);
		const calls: string[] = [];
		const record = async (t: string) => void calls.push(t);
		const old = await pixelUrl(host, KEY, "o".repeat(22), Date.now() - 200 * 86_400_000);
		const live = await pixelUrl(host, KEY, "l".repeat(22));
		for (const [url, method] of [
			[old, "GET"],
			[live, "HEAD"],
		] as const) {
			const c = ctx();
			const r = await trackingFetch(new Request(url, { method }), env, c.ctx, record);
			await Promise.all(c.waits);
			expect(r.status).toBe(200);
			expect(r.headers.get("x-content-type-options")).toBe("nosniff");
		}
		expect(calls).toEqual([]);
		const post = await trackingFetch(new Request(live, { method: "POST" }), env, ctx().ctx, record);
		expect(post.status).toBe(405);
		for (let i = 0; i < 3; i++) {
			const c = ctx();
			await trackingFetch(new Request(live), env, c.ctx, record);
			await Promise.all(c.waits);
		}
		expect(calls).toEqual(["l".repeat(22)]);
	});

	it("puts the image before the real closing body tag", () => {
		const html =
			"<html><body><p>hi</p><!-- </body> --><script>var s='</body>'</script></body></html>";
		const out = injectPixel(html, "https://t.example/x.gif");
		expect(out).toContain("<!-- </body> -->");
		expect(out).toContain("var s='</body>'</script><img");
	});
});

describe("P1-3: an event leaves other pending pushes alone", () => {
	it("drops only TrackingEvent from the touched set", async () => {
		await runInDurableObject(namedStub(env, "r6-touched"), async (_i, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.takeTouched();
			store.change("Email", "e1", "u");
			store.change("TrackingEvent", "v1", "c");
			store.untouch("TrackingEvent");
			expect(store.takeTouched()).toEqual(["Email"]);
		});
	});
});

describe("P2-3: tracking properties need the capability", () => {
	it("refuses track and hides tracking state without it", async () => {
		const r = await api(
			["urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
			[
				[
					"EmailSubmission/set",
					{ accountId: "alex", create: { s: { emailId: "x", identityId: "y", track: true } } },
					"s",
				],
				["EmailSubmission/get", { accountId: "alex", ids: null }, "g"],
			],
		);
		const notCreated = r[0]?.[1].notCreated as Record<string, { properties?: string[] }>;
		expect(notCreated.s?.properties).toEqual(["track"]);
		for (const s of (r[1]?.[1].list ?? []) as Record<string, unknown>[])
			expect(s).not.toHaveProperty("trackingState");
	});
});

describe("P2-5: result maps keep any creation id", () => {
	it("returns a __proto__ creation id in created", async () => {
		// JSON.stringify of a literal drops a "__proto__" key, so the body is written by hand.
		const body = `{"using":["urn:ietf:params:jmap:core","https://alexmiller.net/jmap/settings"],"methodCalls":[["Setting/set",{"accountId":"alex","create":{"__proto__":{"key":"r6.proto","value":1}}},"s"]]}`;
		const res = await exports.default.fetch(
			new Request("https://mail.test/jmap/api", {
				method: "POST",
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				body,
			}),
		);
		const text = await res.text();
		expect(text).toMatch(/"created":\{"__proto__":\{"id":/);
	});

	it("caps EmailSubmission/get, Email/parse and SearchSnippet/get", async () => {
		const many = Array.from({ length: 501 }, (_, i) => `x${i}`);
		const r = await api(
			["urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
			[
				["EmailSubmission/get", { accountId: "alex", ids: many }, "a"],
				["Email/parse", { accountId: "alex", blobIds: many }, "b"],
				["SearchSnippet/get", { accountId: "alex", emailIds: many }, "c"],
			],
		);
		for (const x of r) expect(x[1].type).toBe("requestTooLarge");
	});
});

describe("P2-7: triage ordering and alert senders", () => {
	const input = (headers: string[], o: Partial<RuleInput>): RuleInput => ({
		parsed: parseEmail(mime(headers, "Security advisory CVE-2026-12345 affects your repo.")),
		authFrom: null,
		contact: false,
		override: null,
		...o,
	});

	it("keeps a GitHub security alert a GitHub item, not a code", () => {
		const h = [
			"From: <notifications@github.com>",
			"Subject: [o/r] Security alert: verify dependency 202612345",
			"X-GitHub-Reason: security_alert",
		];
		expect(classify(input(h, { authFrom: "notifications@github.com" })).category).toBe("dev");
	});

	it("gives a GitHub security alert with a CVE number no code fact", () => {
		const h = [
			"From: <notifications@github.com>",
			"Subject: [o/r] Security alert: verify dependency 202612345",
			"X-GitHub-Reason: security_alert",
		];
		const facts = keyFacts(input(h, {}).parsed, "notifications@github.com");
		expect(facts.some((f) => f.kind === "code")).toBe(false);
	});

	it("reads an alert sender's domain after the last @", () => {
		const h = ['From: <"a@grafana.com"@evil.example>', "Subject: [FIRING:1] CPU"];
		expect(classify(input(h, { authFrom: "a@grafana.com@evil.example" })).category).not.toBe("dev");
	});

	it("matches Grafana hosts exactly", () => {
		const h = ["From: <a@evil-grafana.example>", "Subject: [FIRING:1] CPU"];
		expect(classify(input(h, { authFrom: "a@evil-grafana.example" })).category).not.toBe("dev");
		expect(classify(input(h, { authFrom: "alerts@grafana.net" }))).toMatchObject({
			category: "dev",
			reason: "alert firing",
		});
	});

	it("doesn't alert a GitHub notification as a code", async () => {
		await runInDurableObject(namedStub(env, "r6-alert"), async (_i, state) => {
			migrate(state.storage);
			const store = new Store(state.storage, env.ACCOUNT_ID);
			const parsed = parseEmail(
				mime(
					[
						"From: <notifications@github.com>",
						"Subject: Security alert: verification 202612345",
						"X-GitHub-Reason: security_alert",
						"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=github.com",
					],
					"x",
				),
			);
			expect(alertReason(store, parsed)).not.toBe("code");
		});
	});
});

describe("P3: XML prefixes resolve from own bindings only", () => {
	it("refuses an inherited prefix name", () => {
		expect(() => parseXml("<toString:x/>")).toThrow(/unbound prefix/);
	});
});

import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { issueRequest, parseFeedback } from "../src/feedback";
import { acceptMessage } from "../src/ingest/accept";
import { contentHash } from "../src/ingest/dedupe";
import { handleIngestBatch } from "../src/ingest/queue";
import type { IngestMessage } from "../src/ingest/types";
import { highlight } from "../src/jmap/mail";

const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"https://alexmiller.net/jmap/facts",
];
const ACCOUNT = "alex";
type Responses = [string, Record<string, unknown>, string][];

async function jmap(methodCalls: unknown[]): Promise<Responses> {
	const res = await exports.default.fetch(
		new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ using: USING, methodCalls }),
		}),
	);
	expect(res.status).toBe(200);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function result(responses: Responses, callId: string): Record<string, unknown> {
	const r = responses.find((x) => x[2] === callId);
	if (!r || r[0] === "error") throw new Error(`method error ${JSON.stringify(r)}`);
	return r[1];
}

function raw(received: string, messageId: string | null): Uint8Array {
	return new TextEncoder().encode(
		[
			`Received: ${received}`,
			"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.p=reject",
			"From: Bo <bo@example.org>",
			"To: alex@household.test",
			"Subject: Quarterly invoice",
			...(messageId ? [`Message-ID: <${messageId}>`] : []),
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"",
			"Invoice attached.",
			"",
		].join("\r\n"),
	);
}

/** Accepts and ingests through the real queue consumer. Returns the Email id. */
async function deliver(bytes: Uint8Array): Promise<string> {
	const rec = await acceptMessage(env, bytes, {
		mailFrom: "bo@example.org",
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const batch = {
		queue: "cf-mail-ingest",
		messages: [
			{
				id: rec.receiptId,
				timestamp: new Date(),
				attempts: 1,
				body: { receiptId: rec.receiptId, accountId: ACCOUNT } satisfies IngestMessage,
				ack() {},
				retry() {},
			},
		],
	} as unknown as MessageBatch<IngestMessage>;
	await handleIngestBatch(batch, env, {} as ExecutionContext);
	const q = result(
		await jmap([
			[
				"Email/query",
				{ accountId: ACCOUNT, sort: [{ property: "receivedAt", isAscending: false }], limit: 1 },
				"q",
			],
		]),
		"q",
	);
	return (q.ids as string[])[0] as string;
}

describe("facts extension", () => {
	it("hashes the same message the same way after transit headers change", async () => {
		expect(await contentHash(raw("from a by b", "x@y"))).toBe(
			await contentHash(raw("from c by d", "x@y")),
		);
		expect(await contentHash(raw("from a by b", "x@y"))).not.toBe(
			await contentHash(raw("from a by b", "z@y")),
		);
	});

	it("groups a redelivery under the first copy and exposes the auth result", async () => {
		const first = await deliver(raw("from mx1 by cf", "inv-1@example.org"));
		const second = await deliver(raw("from mx2 by cf", "inv-1@example.org"));
		const other = await deliver(raw("from mx2 by cf", "inv-2@example.org"));
		const list = result(
			await jmap([
				[
					"Email/get",
					{
						accountId: ACCOUNT,
						ids: [first, second, other],
						properties: ["duplicateOf", "authResult", "header:List-Id:asText"],
					},
					"g",
				],
			]),
			"g",
		).list as Record<string, unknown>[];
		expect(list.map((e) => e.duplicateOf)).toEqual([null, first, null]);
		expect(list[0]?.authResult).toEqual({
			spf: "pass",
			dkim: "pass",
			dmarc: "pass",
			dmarcPolicy: "reject",
			headerFrom: null,
			authserv: "mx.cloudflare.net",
		});
		expect(list[0]?.["header:List-Id:asText"]).toBeNull();
	});

	it("highlights filter terms in snippets and advertises the index cap", async () => {
		expect(highlight("Quarterly <invoice>", ["invo"])).toBe(
			"Quarterly &lt;<mark>invoice</mark>&gt;",
		);
		expect(highlight("Nothing here", ["invo"])).toBeNull();
		const q = result(
			await jmap([
				["Email/query", { accountId: ACCOUNT, filter: { text: "invoice" } }, "q"],
				[
					"SearchSnippet/get",
					{
						accountId: ACCOUNT,
						filter: { text: "invoice" },
						"#emailIds": { resultOf: "q", name: "Email/query", path: "/ids" },
					},
					"s",
				],
			]),
			"s",
		);
		const list = q.list as { subject: string; preview: string }[];
		expect(list.length).toBeGreaterThan(0);
		expect(list[0]?.subject).toBe("Quarterly <mark>invoice</mark>");
		const session = (await (
			await exports.default.fetch(new Request("https://mail.test/jmap/session", { headers: AUTH }))
		).json()) as { accounts: Record<string, { accountCapabilities: Record<string, unknown> }> };
		expect(
			session.accounts[ACCOUNT]?.accountCapabilities["https://alexmiller.net/jmap/facts"],
		).toEqual({ maxSearchTextBytes: 65536 });
	});
});

describe("feedback", () => {
	it("needs auth, configuration and a valid body", async () => {
		const post = (headers: Record<string, string>, body: unknown) =>
			exports.default.fetch(
				new Request("https://mail.test/feedback", {
					method: "POST",
					headers,
					body: JSON.stringify(body),
				}),
			);
		expect((await post({}, { title: "x", body: "" })).status).toBe(401);
		// No FEEDBACK_GITHUB_TOKEN in tests.
		expect((await post(AUTH, { title: "x", body: "" })).status).toBe(503);
		expect(parseFeedback({ title: "", body: "" })).toMatch(/title/);
		expect(parseFeedback({ title: "Crash", body: "b", context: { app: 1 } })).toMatch(/context/);
	});

	it("files an issue with the device and context", async () => {
		const f = parseFeedback({ title: "Crash on open", body: "Steps", context: { app: "1.0" } });
		if (typeof f === "string") throw new Error(f);
		const req = issueRequest("o/r", "tok", f, {
			kind: "device",
			clientId: "c1",
			clientName: "Courier Mac",
		});
		expect(req.url).toBe("https://api.github.com/repos/o/r/issues");
		const body = (await req.json()) as { title: string; body: string; labels: string[] };
		expect(body.labels).toEqual(["feedback"]);
		expect(body.body).toContain("Filed in-app by Courier Mac (c1)");
		expect(body.body).toContain("| app | 1.0 |");
	});
});

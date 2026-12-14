import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { readBlob } from "../src/account/blobs";
import { runSend } from "../src/account/outbound";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	classifyOpen,
	deviceClass,
	injectPixel,
	nextState,
	PIXEL,
	pixelUrl,
	tokenTag,
	trackingHost,
} from "../src/tracking";

type Responses = [string, Record<string, unknown>, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/tracking",
];
const KEY = "test-tracking-key";

async function jmap(object: string, methodCalls: unknown[]): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, { kind: "owner" });
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Record<string, unknown> {
	const hit = r.find(([name, , c]) => c === id && name !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

describe("tracking helpers", () => {
	it("signs tokens, injects one image and labels fetches", async () => {
		expect(PIXEL.length).toBe(43);
		expect(await tokenTag(KEY, "a".repeat(22))).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(await tokenTag(KEY, "a".repeat(22))).not.toBe(await tokenTag("other", "a".repeat(22)));
		expect(injectPixel("<html><body><p>Hi</p></BODY></html>", "https://t/x.gif")).toBe(
			'<html><body><p>Hi</p><img src="https://t/x.gif" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px"></BODY></html>',
		);
		expect(injectPixel("<p>Hi</p>", "u")).toMatch(/^<p>Hi<\/p><img src="u"/);

		expect(classifyOpen("Mozilla/5.0", 714, 3_600_000)).toBe("apple-privacy");
		expect(classifyOpen("Mozilla/5.0", null, 5_000)).toBe("scanner");
		expect(classifyOpen("Mozilla/5.0", 26211, 3_600_000)).toBe("scanner");
		expect(classifyOpen("Mozilla/5.0 (via ggpht.com GoogleImageProxy)", 15169, 3_600_000)).toBe(
			"proxy",
		);
		expect(classifyOpen("Mozilla/5.0 Thunderbird", 7922, 3_600_000)).toBe("client");
		expect(
			deviceClass("Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) Mobile/15E148"),
		).toBe("phone");
		expect(deviceClass("Mozilla/5.0 (iPad; CPU OS 27_2 like Mac OS X)")).toBe("tablet");
		expect(deviceClass("Mozilla/5.0 (Linux; Android 16; Pixel Tablet)")).toBe("tablet");
		expect(deviceClass("Mozilla/5.0 (Linux; Android 16; Pixel 10) Mobile Safari")).toBe("phone");
		expect(deviceClass("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("desktop");
		expect(deviceClass("curl/8")).toBeNull();

		expect(nextState("noSignal", "scanner")).toBe("automaticLoad");
		expect(nextState("automaticLoad", "client")).toBe("possibleOpen");
		expect(nextState("possibleOpen", "apple-privacy")).toBe("possibleOpen");
	});

	it("serves the same GIF for good and bad tags, and nothing else on the tracking host", async () => {
		const host = trackingHost(env);
		const token = "b".repeat(22);
		const good = await pixelUrl(host, KEY, token);
		const exp = good.split(".").at(-3) as string;
		for (const url of [good, `https://${host}/o/${token}.${exp}.${"c".repeat(22)}.gif`]) {
			const r = await exports.default.fetch(new Request(url));
			expect(r.status).toBe(200);
			expect(r.headers.get("content-type")).toBe("image/gif");
			expect(r.headers.get("cache-control")).toContain("no-store");
			expect(new Uint8Array(await r.arrayBuffer())).toEqual(PIXEL);
		}
		const api = await exports.default.fetch(new Request(`https://${host}/.well-known/jmap`));
		expect(api.status).toBe(404);
	});
});

describe("tracked submissions", () => {
	it("tracks an opted-in HTML send, keeps the Sent snapshot clean, and records honest states", async () => {
		const object = "tracking-flow";
		const setup = await jmap(object, [
			["Identity/get", { accountId: "alex" }, "i"],
			["Mailbox/get", { accountId: "alex", ids: null }, "m"],
		]);
		const identityId = (pick(setup, "i").list as { id: string }[])[0]?.id as string;
		const drafts = (pick(setup, "m").list as { id: string; role: string | null }[]).find(
			(m) => m.role === "drafts",
		)?.id as string;
		const draft = (html: boolean) => ({
			mailboxIds: { [drafts]: true },
			keywords: { $draft: true },
			from: [{ name: "Alex", email: "alex@household.test" }],
			to: [{ name: "Ann", email: "ann@example.com" }],
			subject: "Proposal",
			bodyValues: { b: { value: html ? "<html><body><p>Hi Ann</p></body></html>" : "Hi Ann" } },
			[html ? "htmlBody" : "textBody"]: [{ partId: "b", type: html ? "text/html" : "text/plain" }],
		});
		const r = await jmap(object, [
			["Email/set", { accountId: "alex", create: { h: draft(true), t: draft(false) } }, "d"],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						sh: { identityId, emailId: "#h", track: true },
						st: { identityId, emailId: "#t", track: true },
						bad: { identityId, emailId: "#h", track: "yes" },
					},
				},
				"s",
			],
		]);
		const s = pick(r, "s");
		const created = s.created as Record<
			string,
			{ id: string; track: boolean; trackingState: string }
		>;
		expect(created.sh).toMatchObject({ track: true, trackingState: "noSignal" });
		// Plain text can't carry the image.
		expect(created.st).toMatchObject({ track: false, trackingState: "notTracked" });
		expect((s.notCreated as Record<string, unknown>).bad).toMatchObject({
			type: "invalidProperties",
			properties: ["track"],
		});
		const id = created.sh?.id as string;

		const sent: { html?: string }[] = [];
		const { token, blobId } = await runInDurableObject(
			namedStub(env, object),
			async (_i, state) => {
				const store = new Store(state.storage, "alex");
				const email = {
					send: async (m: { html?: string }) => {
						sent.push(m);
						return { messageId: "cf-1" };
					},
				} as unknown as SendEmail;
				await runSend(
					{
						store,
						bucket: env.BLOBS,
						email,
						sendEnabled: true,
						tracking: { key: KEY, host: trackingHost(env) },
					},
					id,
				);
				return state.storage.sql
					.exec<{ token: string; blobId: string; released: number | null }>(
						"SELECT tracking_token AS token, blob_id AS blobId, released_at AS released FROM outbox WHERE id = ?",
						id,
					)
					.one();
			},
		);
		const url = await pixelUrl(trackingHost(env), KEY, token);
		expect(sent[0]?.html).toBe(`<html><body><p>Hi Ann</p>${injectPixel("", url)}</body></html>`);
		const snapshot = new TextDecoder().decode((await readBlob(env.BLOBS, blobId)) ?? undefined);
		expect(snapshot).not.toContain("/o/");

		// Make the release old enough that fetches aren't counted as delivery-time scanners.
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			state.storage.sql.exec(
				"UPDATE outbox SET released_at = ? WHERE id = ?",
				Date.now() - 3_600_000,
				id,
			);
		});
		const stub = namedStub(env, object);
		expect(await stub.recordOpen(token, "Mozilla/5.0", 714)).toBe(true);
		expect(await stub.recordOpen(token, "Mozilla/5.0", 714)).toBe(false);
		expect(await stub.recordOpen(token, "Mozilla/5.0 (Macintosh) Thunderbird", 7922)).toBe(true);
		expect(await stub.recordOpen("z".repeat(22), "x", null)).toBe(false);

		const after = await jmap(object, [
			["EmailSubmission/get", { accountId: "alex", ids: [id] }, "g"],
			[
				"TrackingEvent/query",
				{ accountId: "alex", filter: { submissionId: id }, sort: [{ property: "at" }] },
				"q",
			],
			[
				"TrackingEvent/get",
				{ accountId: "alex", "#ids": { resultOf: "q", name: "TrackingEvent/query", path: "/ids" } },
				"e",
			],
		]);
		expect((pick(after, "g").list as { trackingState: string }[])[0]?.trackingState).toBe(
			"possibleOpen",
		);
		// The repeat inside the cooldown changed nothing, so it isn't stored (round 9).
		expect(
			(pick(after, "e").list as { source: string; device: string | null }[]).map((e) => [
				e.source,
				e.device,
			]),
		).toEqual([
			["apple-privacy", null],
			["client", "desktop"],
		]);

		// At most 50 events per token.
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			for (let i = 0; i < 48; i++)
				state.storage.sql.exec(
					"INSERT INTO x_object (type, id, data, created, updated) VALUES ('TrackingEvent', ?, ?, 0, 0)",
					`vfill${i}`,
					JSON.stringify({ submissionId: id, at: "2026-12-06T00:00:00Z", source: "client" }),
				);
		});
		await stub.recordOpen(token, "Mozilla/5.0 Thunderbird", 7922);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const n = state.storage.sql
				.exec<{ n: number }>("SELECT COUNT(*) AS n FROM x_object WHERE type = 'TrackingEvent'")
				.one().n;
			expect(n).toBe(50);
		});

		// track: false stops recording and keeps the state the events reached.
		const stop = await jmap(object, [
			[
				"EmailSubmission/set",
				{ accountId: "alex", update: { [id]: { track: false }, nope: { track: false } } },
				"u",
			],
			["EmailSubmission/get", { accountId: "alex", ids: [id] }, "g"],
		]);
		expect(pick(stop, "u").updated).toEqual({ [id]: null });
		expect((pick(stop, "u").notUpdated as Record<string, unknown>).nope).toMatchObject({
			type: "notFound",
		});
		expect((pick(stop, "g").list as unknown[])[0]).toMatchObject({
			track: false,
			trackingState: "possibleOpen",
		});
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			state.storage.sql.exec("DELETE FROM x_object WHERE type = 'TrackingEvent'");
		});
		expect(await stub.recordOpen(token, "Mozilla/5.0 (iPhone) Mobile", 7922)).toBe(false);
		const on = await jmap(object, [
			["EmailSubmission/set", { accountId: "alex", update: { [id]: { track: true } } }, "u"],
		]);
		expect((pick(on, "u").notUpdated as Record<string, unknown>)[id]).toMatchObject({
			type: "invalidProperties",
		});
	});
});

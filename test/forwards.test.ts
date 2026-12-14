import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { alertText, sendAlert } from "../src/alert";
import { accessHeaders } from "./helpers";

const OWNER = { authorization: "Bearer test-token" };

describe("shadow-forward alerting", () => {
	it("marks a long-pending forward unknown, reports it once, and lets the owner resolve it", async () => {
		const stub = namedStub(env, "alex");
		const id = "01KFWDPROBLEM0000000000001";
		const late = "01KFWDPROBLEM0000000000002";
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const old = Date.now() - 6 * 60_000;
			for (const [rid, at, fs] of [
				[id, old, "pending"],
				[late, old + 1, "failed"],
			] as const)
				store.run(
					`INSERT INTO receipt (id, received_at, mail_from, rcpt_to, source, size, sha256, status, forward_to, forward_state, updated_at)
					VALUES (?, ?, 'a@x', 'alex@household.test', 'routing', 1, 'h', 'stored', 'me@gmail.com', ?, ?)`,
					rid,
					at,
					fs,
					at,
				);
		});
		const r1 = await stub.tick();
		expect(r1.forwards.map((f) => [f.receiptId, f.state])).toEqual([
			[id, "unknown"],
			[late, "failed"],
		]);
		expect(alertText(r1)).toContain(id);
		await stub.markForwardsAlerted([id, late]);
		expect((await stub.tick()).forwards).toEqual([]);
		// A late confirmation still lands.
		await stub.recordForward(id, "accepted");
		const listed = (await (
			await exports.default.fetch(
				new Request("https://mail.example/admin/forwards", {
					headers: { ...OWNER, ...(await accessHeaders()) },
				}),
			)
		).json()) as { receiptId: string }[];
		expect(listed.map((f) => f.receiptId)).toEqual([late]);
		const resolve = async (rid: string) =>
			exports.default.fetch(
				new Request(`https://mail.example/admin/forwards/${rid}/resolve`, {
					method: "POST",
					headers: { ...OWNER, ...(await accessHeaders()) },
				}),
			);
		expect((await resolve(late)).status).toBe(204);
		expect((await resolve(late)).status).toBe(404);
		expect((await resolve("nope")).status).toBe(400);
	});

	it("posts alerts to the webhook and reports whether it took them", async () => {
		const seen: Request[] = [];
		const ok = await sendAlert(
			{ ...env, ALERT_WEBHOOK_URL: "https://hooks.example/a", ALERT_WEBHOOK_TOKEN: "t" },
			"hello",
			(async (input: RequestInfo, init?: RequestInit) => {
				seen.push(new Request(input, init));
				return new Response("ok");
			}) as typeof fetch,
		);
		expect(ok).toBe(true);
		expect(seen[0]?.headers.get("authorization")).toBe("Bearer t");
		expect(await seen[0]?.json()).toEqual({ title: "courier-server", text: "hello" });
		const { ALERT_WEBHOOK_URL: _u, ...bare } = env;
		expect(await sendAlert(bare as Env, "x")).toBe(false);
		expect(alertText({ overdueMs: 0, requeued: 0, backupError: null, forwards: [] })).toBeNull();
	});
});

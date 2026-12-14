// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import inference from "../src/inference";
import { writeObject } from "../src/jmap/objects";
import {
	courierAi,
	DEFAULT_TRIAGE_AI_MODEL,
	DIGEST_MODEL,
	EMBEDDING_MODEL,
	GatewayBudgetReached,
	gatewayPaused,
	RERANKER_MODEL,
} from "../src/triage/workers-ai";

function call(
	model: string,
	inputs: Record<string, unknown>,
	run: (...args: unknown[]) => Promise<unknown>,
) {
	return inference.fetch(
		new Request("https://test.invalid", {
			method: "POST",
			headers: { "cf-aig-gateway-id": "other", "cf-aig-collect-log": "true" },
			body: JSON.stringify({ model, inputs, gateway: { id: "other" } }),
		}),
		{ AI: { run } as unknown as Ai },
	);
}

describe("Private inference", () => {
	it("pins every approved model to the same non-logging gateway and ignores caller options", async () => {
		for (const [model, inputs] of [
			[DEFAULT_TRIAGE_AI_MODEL, { model: "clef-2", state: "test", questions: {} }],
			[EMBEDDING_MODEL, { text: ["test"] }],
			[RERANKER_MODEL, { query: "test", contexts: [{ text: "test" }], top_k: 1 }],
			[
				DIGEST_MODEL,
				{
					messages: [{ role: "user", content: "test" }],
					max_tokens: 10,
					temperature: 0,
					response_format: { type: "json_object" },
				},
			],
		] as const) {
			const calls: unknown[][] = [];
			const response = await call(model, inputs, async (...args) => {
				calls.push(args);
				return { result: 42 };
			});
			expect(await response.json()).toEqual({ result: 42 });
			expect(calls).toEqual([
				[
					model,
					inputs,
					{
						gateway: {
							id: "courier-triage",
							skipCache: true,
							collectLog: false,
							retries: { maxAttempts: 1 },
						},
					},
				],
			]);
		}
	});
	it("refuses provider, model and option overrides before inference", async () => {
		let calls = 0;
		const run = async () => calls++;
		for (const [model, inputs] of [
			["other/model", {}],
			[DEFAULT_TRIAGE_AI_MODEL, { model: "unapproved" }],
			[EMBEDDING_MODEL, { text: ["test"], gateway: { id: "default" } }],
			[DIGEST_MODEL, { messages: [], stream: true }],
		] as const)
			expect((await call(model, inputs, run)).status).toBe(400);
		expect(calls).toBe(0);
	});
	it("distinguishes temporary throttling from a spend rejection without returning provider details", async () => {
		for (const [message, status] of [
			["429 Too Many Requests", 503],
			["Spending limit exceeded", 429],
		] as const) {
			const response = await call(EMBEDDING_MODEL, { text: ["test"] }, async () => {
				throw new Error(`${message} sensitive details`);
			});
			expect(response.status).toBe(status);
			expect(await response.text()).toBe("");
		}
	});
	it("pauses all models on confirmed spend refusal, and resumes at midnight UTC", async () => {
		await runInDurableObject(namedStub(env, "gateway-paused"), async (_i, state) => {
			const store = new Store(state.storage, "alex", "owner");
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{ id: "opt-in", key: "server.hostedProcessing", value: true },
					"c",
				),
			);
			const throttled = courierAi(store, {
				async fetch() {
					return new Response(null, { status: 429 });
				},
			});
			await expect(throttled.run(EMBEDDING_MODEL, { text: ["test"] })).rejects.toThrow(
				"Inference unavailable",
			);
			expect(gatewayPaused(store)).toBe(false);
			let calls = 0;
			const service = courierAi(store, {
				async fetch(url, init) {
					calls++;
					return inference.fetch(new Request(url, init), {
						AI: {
							async run() {
								throw new Error("Spending limit exceeded");
							},
						} as unknown as Ai,
					});
				},
			});
			const next = (Math.floor(Date.now() / 86400000) + 1) * 86400000;
			await expect(service.run(EMBEDDING_MODEL, { text: ["test"] })).rejects.toBeInstanceOf(
				GatewayBudgetReached,
			);
			await expect(service.run(DIGEST_MODEL, { messages: [] })).rejects.toBeInstanceOf(
				GatewayBudgetReached,
			);
			expect(calls).toBe(1);
			expect(gatewayPaused(store, next - 1)).toBe(true);
			expect(gatewayPaused(store, next)).toBe(false);
		});
	});
});

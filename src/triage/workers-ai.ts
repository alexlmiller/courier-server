// SPDX-License-Identifier: AGPL-3.0-only
// Stateless Workers AI only. Verify model availability and retention before enabling a model.
import type { Store } from "../account/store";
import { findObjects } from "../jmap/objects";

export const HOSTED_PROCESSING_KEY = "server.hostedProcessing";

export function hostedProcessingAvailable(env: Env): boolean {
	return String(env.SEMANTIC_AI_ENABLED) === "true" && !!env.TRIAGE_AI;
}

export function hostedProcessingAllowed(store: Store): boolean {
	return findObjects(store, "Setting", "key", HOSTED_PROCESSING_KEY)[0]?.value === true;
}

export const DIGEST_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const DEFAULT_TRIAGE_AI_MODEL = "@cf/cloudflare/clef-2";
export const ROLLUP_MODEL = DEFAULT_TRIAGE_AI_MODEL;
export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";
export const RERANKER_MODEL = "@cf/baai/bge-reranker-base";

// Track validated responses separately. Attempts include failed calls.
// Never store prompts, response text or provider errors in operational status.
type Task = "classification" | "grouping";
export function observeDecision(store: Store, task: Task, ok: boolean) {
	const key = `triage.ai.${task}`;
	store.setMeta(key + (ok ? ".ok" : ".failed"), String(Date.now()));
}

export function decisionStatus(store: Store) {
	const status = (task: Task, model: string) => ({
		model,
		lastSuccess: Number(store.meta(`triage.ai.${task}.ok`)) || null,
		lastFailure: Number(store.meta(`triage.ai.${task}.failed`)) || null,
	});
	return {
		classification: status("classification", DEFAULT_TRIAGE_AI_MODEL),
		grouping: status("grouping", ROLLUP_MODEL),
	};
}

// Cloudflare enforces the shared daily budget. A local hint just avoids repeated rejected
// requests until reset. Losing the hint never restores spending power.
export class GatewayBudgetReached extends Error {}

export function gatewayPaused(store: Store, now = Date.now()): boolean {
	return Number(store.meta("triage.ai.pausedUntil")) > now;
}

export function courierAi(store: Store, service: Pick<Fetcher, "fetch">) {
	return {
		async run(model: string, inputs: Record<string, unknown>): Promise<unknown> {
			// Check consent on every call, including retries and jobs queued before revocation.
			if (!hostedProcessingAllowed(store)) throw new Error("Hosted processing disabled");
			const started = Date.now();
			if (gatewayPaused(store, started)) throw new GatewayBudgetReached();
			const response = await service.fetch("https://courier-inference.invalid/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model, inputs }),
				redirect: "manual",
			});
			if (response.status === 429 && response.headers.get("X-Courier-AI") === "daily-cap") {
				const until = (Math.floor(started / 86_400_000) + 1) * 86_400_000;
				if (Date.now() < until) store.setMeta("triage.ai.pausedUntil", String(until));
				throw new GatewayBudgetReached();
			}
			if (!response.ok) throw new Error("Inference unavailable");
			return response.json();
		},
	};
}

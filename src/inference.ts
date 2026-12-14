// SPDX-License-Identifier: AGPL-3.0-only
// Private service binding. The caller never supplies the gateway, provider options or headers.
import {
	DEFAULT_TRIAGE_AI_MODEL,
	DIGEST_MODEL,
	EMBEDDING_MODEL,
	RERANKER_MODEL,
} from "./triage/workers-ai";

const fields = new Map([
	[DEFAULT_TRIAGE_AI_MODEL, ["model", "state", "questions"]],
	[DIGEST_MODEL, ["messages", "max_tokens", "response_format", "temperature"]],
	[EMBEDDING_MODEL, ["text"]],
	[RERANKER_MODEL, ["query", "contexts", "top_k"]],
]);

function spendLimit(error: unknown): boolean {
	if (typeof error !== "object" || !error) return false;
	const { message, error: inner } = error as { message?: unknown; error?: { message?: unknown } };
	return [message, inner?.message].some(
		(s) => typeof s === "string" && /spending limit exceeded/i.test(s),
	);
}

function capped() {
	return new Response(null, { status: 429, headers: { "X-Courier-AI": "daily-cap" } });
}

export default {
	async fetch(request: Request, env: { AI: Ai }): Promise<Response> {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const body = await request
			.json<{ model: string; inputs: Record<string, unknown> }>()
			.catch(() => null);
		const allowed = body && fields.get(body.model);
		if (
			!body ||
			!allowed ||
			!body.inputs ||
			typeof body.inputs !== "object" ||
			Array.isArray(body.inputs) ||
			Object.keys(body.inputs).some((key) => !allowed.includes(key)) ||
			(body.model === DEFAULT_TRIAGE_AI_MODEL && body.inputs.model !== "clef-2")
		)
			return new Response(null, { status: 400 });

		try {
			const result = await env.AI.run(body.model, body.inputs, {
				gateway: {
					id: "courier-triage",
					skipCache: true,
					collectLog: false,
					retries: { maxAttempts: 1 },
				},
			});
			if (spendLimit(result)) return capped();
			return Response.json(result);
		} catch (error) {
			// Only a confirmed spend rejection is a daily pause. Ordinary throttling can be retried.
			return spendLimit(error) ? capped() : new Response(null, { status: 503 });
		}
	},
};

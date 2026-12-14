// SPDX-License-Identifier: AGPL-3.0-only
// POST /feedback: files a GitHub issue for in-app feedback.
// The token is a Worker secret (FEEDBACK_GITHUB_TOKEN). Mail content is never added by the server.
import { Hono } from "hono";
import { accountStub } from "./account/stub";
import { authenticate, unauthorized } from "./auth";
import type { Actor } from "./jmap/audit";
import { readCapped } from "./util/body";

export const feedbackRoutes = new Hono<{ Bindings: Env }>();

export interface Feedback {
	title: string;
	body: string;
	/** Free-form client facts: app version, OS, device model. */
	context?: Record<string, string>;
}

export function parseFeedback(input: unknown): Feedback | string {
	const f = input as Partial<Feedback> | null;
	if (!f || typeof f.title !== "string" || !f.title.trim() || f.title.length > 200)
		return "title must be 1-200 characters";
	if (typeof f.body !== "string" || f.body.length > 20_000)
		return "body must be at most 20000 characters";
	if (f.context !== undefined) {
		if (typeof f.context !== "object" || f.context === null || Array.isArray(f.context))
			return "context must be an object";
		const entries = Object.entries(f.context);
		if (
			entries.length > 20 ||
			entries.some(([k, v]) => typeof v !== "string" || k.length > 64 || v.length > 200)
		)
			return "context: at most 20 string entries";
	}
	return { title: f.title.trim(), body: f.body, ...(f.context ? { context: f.context } : {}) };
}

export function issueRequest(repo: string, token: string, f: Feedback, actor: Actor): Request {
	const who = actor.kind === "device" ? `${actor.clientName} (${actor.clientId})` : actor.kind;
	// One table row per entry: no pipes or line breaks from the client.
	const cell = (v: string) => v.replace(/\|/g, "/").replace(/[\r\n]+/g, " ");
	const context = Object.entries(f.context ?? {})
		.map(([k, v]) => `| ${cell(k)} | ${cell(v)} |`)
		.join("\n");
	const body = [
		f.body,
		"",
		`_Filed in-app by ${who}._`,
		...(context ? ["", "| Context | |", "| --- | --- |", context] : []),
	].join("\n");
	return new Request(`https://api.github.com/repos/${repo}/issues`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/vnd.github+json",
			"user-agent": "courier-server",
			"x-github-api-version": "2022-11-28",
			"content-type": "application/json",
		},
		body: JSON.stringify({ title: f.title, body, labels: ["feedback"] }),
	});
}

feedbackRoutes.post("/feedback", async (c) => {
	const actor = await authenticate(c.req.raw, c.env);
	if (actor?.kind !== "owner" && actor?.kind !== "device") return unauthorized();
	if (!c.env.FEEDBACK_GITHUB_TOKEN || !c.env.FEEDBACK_REPO)
		return c.json({ error: "feedback is not configured" }, 503);
	const bytes = await readCapped(c.req.raw, 64 * 1024);
	if (!bytes) return c.json({ error: "too large" }, 413);
	let input: unknown = null;
	try {
		input = JSON.parse(new TextDecoder().decode(bytes));
	} catch {}
	const f = parseFeedback(input);
	if (typeof f === "string") return c.json({ error: f }, 400);
	if (!(await accountStub(c.env).allowFeedback()))
		return c.json({ error: "too many reports this hour" }, 429);
	let issue: { number: number; html_url: string };
	try {
		const res = await fetch(
			issueRequest(c.env.FEEDBACK_REPO, c.env.FEEDBACK_GITHUB_TOKEN, f, actor),
			{
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!res.ok) {
			console.error("feedback: GitHub returned", res.status, await res.text().catch(() => ""));
			return c.json({ error: "could not file the issue" }, 502);
		}
		issue = (await res.json()) as { number: number; html_url: string };
	} catch (e) {
		// A timeout or network error. The name only: the error can carry the request.
		console.error("feedback: GitHub request failed", (e as Error)?.name ?? "error");
		return c.json({ error: "could not file the issue" }, 502);
	}
	return c.json({ number: issue.number, url: issue.html_url }, 201);
});

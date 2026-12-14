import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { namedStub } from "../src/account/stub";
import { sha256Hex } from "../src/util/ids";
import { type Authenticator, accessHeaders, addPasskey, authenticator } from "./helpers";

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});

const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function cookies(res: Response): string {
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

async function register(): Promise<string> {
	const res = await fetch("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Test Agent",
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { client_id: string }).client_id;
}

/** Runs the authorization code flow with PKCE and returns an access token. */
async function connect(
	clientId: string,
	passkey: Authenticator | null = owner,
	scope = "mail",
): Promise<string | null> {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = b64url(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
	);
	const q = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "s1",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	const page = await fetch(`/authorize?${q}`);
	expect(page.status).toBe(200);
	const text = await page.text();
	expect(text).toContain("Test Agent");
	const handle = /name="handle" value="([^"]+)"/.exec(text)?.[1] as string;
	const pkChallenge = /data-challenge="([^"]+)"/.exec(text)?.[1] as string;
	const assertion = passkey ? JSON.stringify(await passkey.assert(pkChallenge)) : "";
	const res = await fetch(`/authorize?${q}`, {
		method: "POST",
		headers: { cookie: cookies(page), "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ handle, assertion, decision: "approve" }),
	});
	if (res.status !== 302) return null;
	const location = new URL(res.headers.get("location") as string);
	expect(location.searchParams.get("state")).toBe("s1");
	const tok = await fetch("/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: location.searchParams.get("code") as string,
			redirect_uri: REDIRECT,
			client_id: clientId,
			code_verifier: verifier,
			resource: `${ORIGIN}/mcp`,
		}),
	});
	expect(tok.status).toBe(200);
	return ((await tok.json()) as { access_token: string }).access_token;
}

let rpcId = 0;
async function mcp(
	token: string,
	method: string,
	params: unknown,
): Promise<Record<string, unknown>> {
	const res = await fetch("/mcp", {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
	});
	const body = await res.text();
	expect(res.status, body).toBe(200);
	const json = body.startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] as string);
	const msg = JSON.parse(json) as { result?: Record<string, unknown>; error?: unknown };
	if (msg.error) throw new Error(JSON.stringify(msg.error));
	return msg.result as Record<string, unknown>;
}

async function tool(token: string, name: string, args: unknown): Promise<unknown> {
	const r = (await mcp(token, "tools/call", { name, arguments: args })) as {
		isError?: boolean;
		content: { text: string }[];
	};
	const text = r.content[0]?.text as string;
	if (r.isError) throw new Error(text);
	return JSON.parse(
		text.startsWith("{") || text.startsWith("[") ? text : text.slice(text.indexOf("\n\n") + 2),
	);
}

async function ownerJmap(methodCalls: unknown[]) {
	const res = await fetch("/jmap/api", {
		method: "POST",
		headers: { authorization: "Bearer test-token", "content-type": "application/json" },
		body: JSON.stringify({
			using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/audit"],
			methodCalls,
		}),
	});
	return ((await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] })
		.methodResponses;
}

describe("MCP", () => {
	it("requires OAuth and advertises the resource metadata", async () => {
		const res = await fetch("/mcp", { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
		// The JMAP API still takes the account token.
		const jmap = await fetch("/jmap/session", { headers: { authorization: "Bearer test-token" } });
		expect(jmap.status).toBe(200);
		// CIMD is advertised because the runtime can actually serve it (compatibility flag set).
		const meta = (await (await fetch("/.well-known/oauth-authorization-server")).json()) as {
			client_id_metadata_document_supported?: boolean;
		};
		expect(meta.client_id_metadata_document_supported).toBe(true);
	});

	it("refuses consent without the owner's passkey", async () => {
		expect(await connect(await register(), null)).toBeNull();
		expect(await connect(await register(), await authenticator())).toBeNull();
	});

	it("lets an agent read, draft and send, and audits each call", async () => {
		const clientId = await register();
		const token = (await connect(clientId)) as string;
		const tools = (await mcp(token, "tools/list", {})) as { tools: { name: string }[] };
		expect(tools.tools.map((t) => t.name).sort()).toEqual([
			"delete_event",
			"find_free_time",
			"get_attachment",
			"get_event",
			"get_thread",
			"jmap",
			"list_events",
			"list_mailboxes",
			"list_reply_owed",
			"mark_spam",
			"marketing_digest",
			"put_event",
			"respond_to_event",
			"search_email",
			"search_events",
			"send_email",
			"triage_report",
			"update_emails",
		]);

		const boxes = (await tool(token, "list_mailboxes", {})) as { role: string }[];
		expect(boxes.map((b) => b.role)).toContain("inbox");

		// triage_report returns null before any training run, and the latest report after one.
		const emptyRep = (await tool(token, "triage_report", {})) as { report: unknown };
		expect(emptyRep.report).toBeNull();
		await namedStub(env, "alex").trainTriage({ reschedule: false });
		const latestRep = (await tool(token, "triage_report", {})) as {
			report: { gateDecision: string; rulesVersion: number } | null;
		};
		expect(latestRep.report?.gateDecision).toBe("no-data");
		expect(typeof latestRep.report?.rulesVersion).toBe("number");

		const draft = (await tool(token, "send_email", {
			to: [{ email: "bob@example.com" }],
			subject: "From an agent",
			text: "Drafted by a test agent.",
			draftOnly: true,
		})) as { draft: { id: string } };
		const laterArgs = {
			to: [{ email: "bob@example.com" }],
			subject: "Scheduled by an agent",
			text: "Hi Bob",
			sendAt: new Date(Date.now() + 3_600_000).toISOString(),
		};
		const later = (await tool(token, "send_email", laterArgs)) as {
			submission: { id: string; undoStatus: string };
		};
		expect(later.submission.undoStatus).toBe("pending");
		// Round 7: a retried identical call returns the first send and writes no second draft.
		const drafts = async () =>
			((await tool(token, "search_email", { mailbox: "drafts" })) as { emails: unknown[] }).emails
				.length;
		const draftCount = await drafts();
		const again = (await tool(token, "send_email", laterArgs)) as {
			repeated?: boolean;
			submission: { id: string };
		};
		expect(again.repeated).toBe(true);
		expect(again.submission.id).toBe(later.submission.id);
		expect(await drafts()).toBe(draftCount);
		// A new key sends the same message again on purpose.
		const fresh = (await tool(token, "send_email", { ...laterArgs, idempotencyKey: "k2" })) as {
			submission: { id: string };
		};
		expect(fresh.submission.id).not.toBe(later.submission.id);

		const found = (await tool(token, "search_email", { mailbox: "drafts" })) as {
			emails: { id: string; subject: string }[];
		};
		expect(found.emails.map((e) => e.id)).toContain(draft.draft.id);
		await tool(token, "update_emails", { emailIds: [draft.draft.id], flagged: true });

		await expect(
			tool(token, "jmap", { methodCalls: [["ThreadNote/get", { accountId: "alex" }, "n"]] }),
		).rejects.toThrow(/not available/);

		// Calendars: create a weekly event, list one week expanded, answer an invitation.
		const ics = (uid: string, lines: string[]) =>
			[
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//t//EN",
				"BEGIN:VEVENT",
				`UID:${uid}`,
				"DTSTAMP:20261201T000000Z",
				...lines,
				"END:VEVENT",
				"END:VCALENDAR",
				"",
			].join("\r\n");
		const put = (await tool(token, "put_event", {
			ics: ics("agent-1", [
				"DTSTART:20261207T150000Z",
				"DTEND:20261207T153000Z",
				"RRULE:FREQ=WEEKLY",
				"SUMMARY:Agent sync",
			]),
		})) as { name: string; etag: string };
		expect(put.name).toBe("agent-1.ics");
		const week = (await tool(token, "list_events", {
			start: "2026-12-14T00:00:00Z",
			end: "2026-12-21T00:00:00Z",
		})) as { name: string; ics: string }[];
		const mine = week.find((e) => e.name === "agent-1.ics");
		const free = (await tool(token, "find_free_time", {
			start: "2026-12-14T14:00:00Z",
			end: "2026-12-14T17:00:00Z",
			minMinutes: 60,
		})) as { free: { start: string; minutes: number }[]; busy: { start: string; end: string }[] };
		expect(free.busy).toMatchObject([
			{ start: "2026-12-14T15:00:00Z", end: "2026-12-14T15:30:00Z" },
		]);
		expect(free.free).toMatchObject([
			{ start: "2026-12-14T14:00:00Z", minutes: 60 },
			{ start: "2026-12-14T15:30:00Z", minutes: 90 },
		]);
		const hits = (await tool(token, "search_events", { query: "sync AGENT" })) as {
			name: string;
			title: string;
			recurring: boolean;
		}[];
		expect(hits).toMatchObject([{ name: "agent-1.ics", title: "Agent sync", recurring: true }]);
		expect(await tool(token, "search_events", { query: "nothing like this" })).toEqual([]);
		expect(mine?.ics).toContain("RECURRENCE-ID:20261214T150000Z");
		expect(mine?.ics).not.toContain("RRULE");
		// Round 7: writing an expanded instance back would erase the series.
		const edited = mine?.ics.replace("SUMMARY:Agent sync", "SUMMARY:Renamed") ?? "";
		await expect(
			tool(token, "put_event", { ics: edited, name: "agent-1.ics", etag: put.etag }),
		).rejects.toThrow(/one instance of a recurring event/);
		const series = (await tool(token, "get_event", { name: "agent-1.ics" })) as {
			ics: string;
			etag: string;
		};
		expect(series.ics).toContain("RRULE:FREQ=WEEKLY");
		await expect(
			tool(token, "put_event", {
				ics: series.ics.replace("RRULE:FREQ=WEEKLY\r\n", ""),
				name: "agent-1.ics",
				etag: series.etag,
			}),
		).rejects.toThrow(/single one/);
		const renamed = (await tool(token, "put_event", {
			ics: series.ics.replace("SUMMARY:Agent sync", "SUMMARY:Renamed"),
			name: "agent-1.ics",
			etag: series.etag,
		})) as { etag: string };
		const nextWeek = (await tool(token, "list_events", {
			start: "2026-12-21T00:00:00Z",
			end: "2026-12-28T00:00:00Z",
		})) as { name: string; ics: string; recurring: boolean }[];
		const following = nextWeek.find((e) => e.name === "agent-1.ics");
		expect(following?.recurring).toBe(true);
		expect(following?.ics).toContain("SUMMARY:Renamed");
		await expect(tool(token, "delete_event", { name: "agent-1.ics" })).rejects.toThrow(
			/wholeSeries/,
		);
		expect(renamed.etag).toBeTruthy();
		await tool(token, "put_event", {
			ics: ics("agent-2", [
				"DTSTART:20261208T150000Z",
				"DTEND:20261208T160000Z",
				"ORGANIZER:mailto:org@example.org",
				"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
			]),
		});
		await tool(token, "respond_to_event", { uid: "agent-2", response: "ACCEPTED" });
		await tool(token, "delete_event", { name: "agent-1.ics", wholeSeries: true });

		// Security review P2-1: a UID with "@" round-trips, and an empty or "." name can't address
		// the calendar itself.
		const google = (await tool(token, "put_event", {
			ics: ics("abc123@google.com", ["DTSTART:20261209T150000Z", "DTEND:20261209T160000Z"]),
		})) as { name: string };
		expect(google.name).toBe("abc123@google.com.ics");
		for (const name of ["", ".", "..", "a/b.ics"])
			await expect(tool(token, "delete_event", { name })).rejects.toThrow(/invalid event name/);
		const still = (await tool(token, "list_events", {
			start: "2026-12-09T00:00:00Z",
			end: "2026-12-10T00:00:00Z",
		})) as { name: string }[];
		expect(still.map((e) => e.name)).toContain("abc123@google.com.ics");

		// P2-2: input errors fail before any blob is written, and still reach the audit log.
		await expect(
			tool(token, "send_email", {
				to: [],
				subject: "x",
				text: "x",
				attachments: [{ name: "a.txt", type: "text/plain", contentBase64: btoa("never stored") }],
			}),
		).rejects.toThrow(/No recipients/);
		await expect(tool(token, "get_attachment", { blobId: `b${"0".repeat(64)}` })).rejects.toThrow(
			/No blob/,
		);
		// Round 5: arguments the schema rejects are audited too.
		await expect(tool(token, "send_email", { to: [], subject: 5, text: "x" })).rejects.toThrow(
			/Invalid arguments/,
		);
		// Round 6: an unknown tool is audited at the tools/call boundary.
		await expect(tool(token, "no_such_tool", {})).rejects.toThrow(/not found/);
		// A bad later attachment stores none of the earlier ones.
		await expect(
			tool(token, "send_email", {
				to: [{ email: "bob@example.com" }],
				subject: "x",
				text: "x",
				attachments: [
					{ name: "a.txt", type: "text/plain", contentBase64: btoa("first of two") },
					{ name: "b.txt", type: "text/plain" },
				],
			}),
		).rejects.toThrow(/give blobId or contentBase64/);
		expect(
			await env.BLOBS.head(`blob/${await sha256Hex(new TextEncoder().encode("first of two"))}`),
		).toBeNull();
		const failures = await ownerJmap([
			["AuditEntry/query", { accountId: "alex", filter: { actor: `agent:${clientId}` } }, "q"],
			[
				"AuditEntry/get",
				{ accountId: "alex", "#ids": { resultOf: "q", name: "AuditEntry/query", path: "/ids" } },
				"g",
			],
		]);
		const failed = (
			(failures[1]?.[1].list ?? []) as { tool: string; error: string | null }[]
		).filter((e) => e.error);
		const sendErrors = failed.filter((e) => e.tool === "send_email").map((e) => e.error);
		expect(sendErrors.some((e) => /No recipients/.test(e ?? ""))).toBe(true);
		expect(sendErrors.some((e) => /give blobId/.test(e ?? ""))).toBe(true);
		expect(failed.find((e) => e.tool === "no_such_tool")?.error).toMatch(/not found/);
		expect(failed.find((e) => e.tool === "get_attachment")?.error).toMatch(/No blob/);
		expect(
			failed.some((e) => e.tool === "send_email" && /Invalid arguments/.test(e.error ?? "")),
		).toBe(true);
		const blobKey = `blob/${await sha256Hex(new TextEncoder().encode("never stored"))}`;
		expect(await env.BLOBS.head(blobKey)).toBeNull();

		// The owner sees each agent call in the audit log, with the client and what changed.
		const r = await ownerJmap([
			["AuditEntry/query", { accountId: "alex", filter: { actor: `agent:${clientId}` } }, "q"],
			[
				"AuditEntry/get",
				{ accountId: "alex", "#ids": { resultOf: "q", name: "AuditEntry/query", path: "/ids" } },
				"g",
			],
			["AuditEntry/query", { accountId: "alex", filter: { objectId: draft.draft.id } }, "o"],
		]);
		const entries = (r[1]?.[1].list ?? []) as {
			tool: string;
			clientName: string;
			changes: { type: string; id: string; op: string }[];
		}[];
		expect(entries.every((e) => e.clientName === "Test Agent")).toBe(true);
		expect(entries.map((e) => e.tool)).toEqual(
			expect.arrayContaining([
				"list_mailboxes",
				"send_email",
				"search_email",
				"update_emails",
				"jmap",
				"put_event",
				"list_events",
				"respond_to_event",
				"delete_event",
			]),
		);
		const answered = entries.find((e) => e.tool === "respond_to_event");
		expect(answered?.changes.some((c) => c.type === "CalendarEvent")).toBe(true);
		const sent = entries.find((e) => e.changes.some((c) => c.type === "EmailSubmission"));
		expect(sent?.tool).toBe("send_email");
		expect(r[2]?.[1].ids).toHaveLength(2);

		// The owner revokes the agent on the admin page, and its token stops working. The account
		// token no longer lists or revokes grants.
		expect(
			(await fetch("/grants/", { headers: { authorization: "Bearer test-token" } })).status,
		).toBe(401);
		const admin = await accessHeaders();
		const state = (await (await fetch("/admin/api/state", { headers: admin })).json()) as {
			grants: { grantId: string; clientId: string; clientName: string; kind: string }[];
		};
		const grant = state.grants.find((g) => g.clientId === clientId);
		expect(grant).toMatchObject({ clientName: "Test Agent", kind: "agent" });
		const del = await fetch(`/admin/api/grants/${grant?.grantId}`, {
			method: "DELETE",
			headers: admin,
		});
		expect(del.status).toBe(204);
		const after = await fetch("/mcp", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: "{}",
		});
		expect(after.status).toBe(401);
	});

	it("signs in a mail client per device, separate from agents", async () => {
		const device = (await connect(await register(), owner, "jmap")) as string;
		const agent = (await connect(await register())) as string;
		const session = (token: string) =>
			fetch("/jmap/session", { headers: { authorization: `Bearer ${token}` } });
		expect((await session(device)).status).toBe(200);
		expect((await session(agent)).status).toBe(401);
		const mcpRes = await fetch("/mcp", {
			method: "POST",
			headers: { authorization: `Bearer ${device}`, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(mcpRes.status).toBe(403);

		// Changes made with a device token are attributed to that device.
		const res = await fetch("/jmap/api", {
			method: "POST",
			headers: { authorization: `Bearer ${device}`, "content-type": "application/json" },
			body: JSON.stringify({
				using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
				methodCalls: [
					["Mailbox/set", { accountId: "alex", create: { m: { name: "Device" } } }, "m"],
				],
			}),
		});
		const body = (await res.json()) as { methodResponses: [string, Record<string, unknown>][] };
		const created = body.methodResponses[0]?.[1].created as
			| Record<string, { id: string }>
			| undefined;
		const id = created?.m?.id;
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));
		const actor = await runInDurableObject(
			stub,
			(_i, state) =>
				state.storage.sql
					.exec<{ actor: string }>(
						"SELECT actor FROM changes WHERE type = 'Mailbox' AND id = ?",
						id ?? "",
					)
					.one().actor,
		);
		expect(actor).toMatch(/^device:/);
	});

	it("closes a device's WebSocket when its grant is revoked", async () => {
		const clientId = await register();
		const device = (await connect(clientId, owner, "jmap")) as string;
		const res = await fetch("/jmap/ws", {
			headers: { authorization: `Bearer ${device}`, upgrade: "websocket" },
		});
		expect(res.status).toBe(101);
		const ws = res.webSocket as WebSocket;
		ws.accept();
		const messages: string[] = [];
		let closed: number | null = null;
		ws.addEventListener("message", (e) => messages.push(String(e.data)));
		ws.addEventListener("close", (e) => {
			closed = e.code;
		});
		const ask = async () => {
			ws.send(
				JSON.stringify({
					"@type": "Request",
					id: "r",
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
					methodCalls: [["Mailbox/get", { accountId: "alex", ids: [] }, "m"]],
				}),
			);
			for (let i = 0; i < 50 && !messages.length && closed === null; i++)
				await new Promise((r) => setTimeout(r, 10));
		};
		await ask();
		expect(messages[0]).toContain('"@type":"Response"');

		// A signed-in device can list and revoke grants too (courier's device list).
		const self = { authorization: `Bearer ${device}` };
		const grants = (await (await fetch("/grants/", { headers: self })).json()) as {
			grantId: string;
			clientId: string;
		}[];
		const grant = grants.find((g) => g.clientId === clientId);
		expect(
			(await fetch(`/grants/${grant?.grantId}`, { method: "DELETE", headers: self })).status,
		).toBe(204);
		// The revoke closes the open socket; it never runs another request.
		for (let i = 0; i < 50 && closed === null; i++) await new Promise((r) => setTimeout(r, 10));
		expect(closed).toBe(1008);
		const again = await fetch("/jmap/ws", {
			headers: { authorization: `Bearer ${device}`, upgrade: "websocket" },
		});
		expect(again.status).toBe(401);

		// A socket whose token has expired stops at its next message.
		const device2 = (await connect(await register(), owner, "jmap")) as string;
		const res2 = await fetch("/jmap/ws", {
			headers: { authorization: `Bearer ${device2}`, upgrade: "websocket" },
		});
		const ws2 = res2.webSocket as WebSocket;
		ws2.accept();
		let closed2: number | null = null;
		ws2.addEventListener("close", (e) => {
			closed2 = e.code;
		});
		await runInDurableObject(env.ACCOUNT.get(env.ACCOUNT.idFromName("alex")), (_i, state) => {
			for (const s of state.getWebSockets()) {
				const att = s.deserializeAttachment() as { session?: { expiresAt: number | null } };
				if (att.session?.expiresAt)
					s.serializeAttachment({ ...att, session: { ...att.session, expiresAt: 1 } });
			}
		});
		ws2.send(JSON.stringify({ "@type": "WebSocketPushEnable", dataTypes: null }));
		for (let i = 0; i < 50 && closed2 === null; i++) await new Promise((r) => setTimeout(r, 10));
		expect(closed2).toBe(1008);

		// Security review P2-3: a device socket stored without a session (accepted before sessions
		// were recorded) is closed rather than trusted, and the object refuses an upgrade that the
		// JMAP route didn't authenticate.
		const device3 = (await connect(await register(), owner, "jmap")) as string;
		const res3 = await fetch("/jmap/ws", {
			headers: { authorization: `Bearer ${device3}`, upgrade: "websocket" },
		});
		const ws3 = res3.webSocket as WebSocket;
		ws3.accept();
		let closed3: number | null = null;
		ws3.addEventListener("close", (e) => {
			closed3 = e.code;
		});
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("alex"));
		await runInDurableObject(stub, (_i, state) => {
			for (const s of state.getWebSockets()) {
				const att = s.deserializeAttachment() as { actor: { kind: string }; session?: unknown };
				if (att.actor.kind === "device") {
					const { session: _drop, ...legacy } = att;
					s.serializeAttachment(legacy);
				}
			}
		});
		ws3.send(JSON.stringify({ "@type": "WebSocketPushEnable", dataTypes: null }));
		for (let i = 0; i < 50 && closed3 === null; i++) await new Promise((r) => setTimeout(r, 10));
		expect(closed3).toBe(1008);
		const bare = await stub.fetch("https://do/ws", { headers: { upgrade: "websocket" } });
		expect(bare.status).toBe(401);
	});
});

// SPDX-License-Identifier: AGPL-3.0-only
// Regression & feature tests for UX, Webmail, Admin, and JMAP parity polish.
import { env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { ADMIN_JS } from "../src/admin/app";
import { CAP_VACATION } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { mailboxes, message } from "../webmail/src/mail.js";
import { suspiciousLink } from "../webmail/src/sections.js";
import { recipients, saveDraft } from "../webmail/src/send.js";
import { identities } from "../webmail/src/transport.js";
import { accessHeaders, authenticator } from "./helpers";
import { testClient } from "./webmail-client";

const appFetch = (path: string, init?: RequestInit) =>
	exports.default.fetch(new Request(`https://mail.test${path}`, init));

const jmap = (methodCalls: unknown[], using?: string[]) =>
	appFetch("/jmap/api", {
		method: "POST",
		headers: {
			authorization: "Bearer test-token",
			"content-type": "application/json",
		},
		body: JSON.stringify({
			using: using ?? [
				"urn:ietf:params:jmap:core",
				"urn:ietf:params:jmap:mail",
				"urn:ietf:params:jmap:submission",
				CAP_VACATION,
			],
			methodCalls,
		}),
	});

beforeEach(async () => {
	await reset();
});

describe("last-passkey lockout guard", () => {
	it("refuses deleting the sole remaining passkey and succeeds once a second passkey exists", async () => {
		const admin = { ...(await accessHeaders()), origin: "https://mail.test" };
		const post = (path: string, data: unknown = {}) =>
			appFetch(`/admin/api/passkeys${path}`, {
				method: "POST",
				headers: { ...admin, "content-type": "application/json" },
				body: JSON.stringify(data),
			});
		const remove = (id: string, approval: unknown) =>
			appFetch(`/admin/api/passkeys/${id}`, {
				method: "DELETE",
				headers: { ...admin, "content-type": "application/json" },
				body: JSON.stringify({ approval }),
			});

		const first = await authenticator();
		const opts1 = await (await post("/options")).json<{ challenge: string }>();
		expect((await post("", await first.register(opts1.challenge, "Primary"))).status).toBe(201);

		const delOpts1 = await (await post(`/${first.id}/delete-options`)).json<{
			challenge: string;
		}>();
		const blocked = await remove(first.id, await first.assert(delOpts1.challenge));
		expect(blocked.status).toBe(409);
		expect(await blocked.text()).toContain("Add another passkey before removing this one");

		// Add a second passkey, then deleting the first succeeds, and deleting the remaining one is blocked.
		const second = await authenticator();
		const opts2 = await (await post("/options")).json<{
			challenge: string;
			approval: { challenge: string };
		}>();
		expect(
			(
				await post("", {
					...(await second.register(opts2.challenge, "Backup")),
					approval: await first.assert(opts2.approval.challenge),
				})
			).status,
		).toBe(201);

		const delOpts2 = await (await post(`/${first.id}/delete-options`)).json<{
			challenge: string;
		}>();
		expect((await remove(first.id, await second.assert(delOpts2.challenge))).status).toBe(204);

		const delOpts3 = await (await post(`/${second.id}/delete-options`)).json<{
			challenge: string;
		}>();
		const blockedLast = await remove(second.id, await second.assert(delOpts3.challenge));
		expect(blockedLast.status).toBe(409);
	});
});

describe("JMAP VacationResponse & auto-reply guards", () => {
	it("advertises urn:ietf:params:jmap:vacationresponse and manages singleton state", async () => {
		const session = await (
			await appFetch("/jmap/session", {
				headers: { authorization: "Bearer test-token" },
			})
		).json<{
			capabilities: Record<string, unknown>;
			primaryAccounts: Record<string, string>;
			accounts: Record<string, { accountCapabilities: Record<string, unknown> }>;
		}>();
		expect(session.capabilities[CAP_VACATION]).toEqual({});
		expect(session.primaryAccounts[CAP_VACATION]).toBe("alex");
		expect(session.accounts.alex?.accountCapabilities[CAP_VACATION]).toEqual({});

		const initial = await (
			await jmap([["VacationResponse/get", { accountId: "alex", ids: ["singleton", "nope"] }, "g"]])
		).json<{ methodResponses: [string, Record<string, unknown>, string][] }>();
		expect(initial.methodResponses[0]?.[0]).toBe("VacationResponse/get");
		expect(initial.methodResponses[0]?.[1]).toMatchObject({
			list: [{ id: "singleton", isEnabled: false, fromDate: null, toDate: null }],
			notFound: ["nope"],
		});

		// Reject inverted window.
		const badWindow = await (
			await jmap([
				[
					"VacationResponse/set",
					{
						accountId: "alex",
						update: {
							singleton: {
								isEnabled: true,
								fromDate: "2026-12-25T00:00:00Z",
								toDate: "2026-12-20T00:00:00Z",
								subject: "Away",
								textBody: "Back soon.",
							},
						},
					},
					"s1",
				],
			])
		).json<{
			methodResponses: [string, { notUpdated?: Record<string, { type: string }> }, string][];
		}>();
		expect(badWindow.methodResponses[0]?.[1].notUpdated?.singleton?.type).toBe("invalidProperties");

		// Enable with valid fields.
		const enabled = await (
			await jmap([
				[
					"VacationResponse/set",
					{
						accountId: "alex",
						update: {
							singleton: {
								isEnabled: true,
								fromDate: "2026-01-01T00:00:00Z",
								toDate: "2027-12-31T00:00:00Z",
								subject: "Out of office",
								textBody: "I am away and will reply next week.",
							},
						},
					},
					"s2",
				],
				["VacationResponse/get", { accountId: "alex", ids: ["singleton"] }, "g2"],
			])
		).json<{ methodResponses: [string, Record<string, unknown>, string][] }>();
		expect(enabled.methodResponses[0]?.[1]).toMatchObject({
			updated: { singleton: null },
		});
		expect(enabled.methodResponses[1]?.[1]).toMatchObject({
			list: [
				{
					id: "singleton",
					isEnabled: true,
					subject: "Out of office",
					textBody: "I am away and will reply next week.",
				},
			],
		});
	});

	it("enqueues a safe RFC 3834 vacation reply once per sender per 7 days and skips bulk/loop/role mail", async () => {
		const res = await jmap([
			[
				"VacationResponse/set",
				{
					accountId: "alex",
					update: {
						singleton: {
							isEnabled: true,
							subject: "Away",
							textBody: "Thanks for writing — I am out of office.",
						},
					},
				},
				"v",
			],
		]);
		expect(res.status).toBe(200);

		const stub = accountStub(env);
		const deliver = async (id: string, mailFrom: string, raw: string) => {
			const bytes = new TextEncoder().encode(raw);
			await env.BLOBS.put(`raw/${id}`, bytes);
			await stub.recordReceipt({
				accountId: "alex",
				receiptId: id,
				receivedAt: Date.now(),
				mailFrom,
				rcptTo: "alex@household.test",
				source: "test",
				rawKey: `raw/${id}`,
				size: bytes.byteLength,
				sha256: `sha-${id}`,
				authResults: null,
				forwardTo: null,
			});
			await stub.ingest(id, parseEmail(bytes));
		};

		// 1. Direct human email -> enqueues vacation-reply job.
		await deliver(
			"vac-direct-1",
			"hannah@example.test",
			[
				"From: Hannah <hannah@example.test>",
				"To: Alex <alex@household.test>",
				"Subject: Lunch next week?",
				"Message-ID: <m1@example.test>",
				"",
				"Are you free Tuesday?",
			].join("\r\n"),
		);

		// 2. Second message from same sender within 7 days -> deduped.
		await deliver(
			"vac-direct-2",
			"hannah@example.test",
			[
				"From: Hannah <hannah@example.test>",
				"To: Alex <alex@household.test>",
				"Subject: Follow up",
				"Message-ID: <m2@example.test>",
				"",
				"Checking again.",
			].join("\r\n"),
		);

		// 3. Auto-submitted / bulk / noreply / own-sender / Bcc-only -> all skipped.
		await deliver(
			"vac-auto",
			"other@example.test",
			[
				"From: other@example.test",
				"To: alex@household.test",
				"Auto-Submitted: auto-replied",
				"Subject: Loop test",
				"",
				"Do not reply to auto-replies.",
			].join("\r\n"),
		);
		await deliver(
			"vac-bulk",
			"news@example.test",
			[
				"From: news@example.test",
				"To: alex@household.test",
				"Precedence: bulk",
				"Subject: Weekly newsletter",
				"",
				"Bulk mail.",
			].join("\r\n"),
		);
		await deliver(
			"vac-role",
			"noreply@example.test",
			[
				"From: noreply@example.test",
				"To: alex@household.test",
				"Subject: Automated notice",
				"",
				"Automated.",
			].join("\r\n"),
		);
		await deliver(
			"vac-self",
			"alex@household.test",
			[
				"From: alex@household.test",
				"To: alex@household.test",
				"Subject: Note to self",
				"",
				"Self mail.",
			].join("\r\n"),
		);
		await deliver(
			"vac-bcc",
			"bccsender@example.test",
			[
				"From: bccsender@example.test",
				"To: someoneelse@example.test",
				"Subject: Hidden recipient",
				"",
				"Not addressed directly.",
			].join("\r\n"),
		);

		const rawStub = env.ACCOUNT.get(stub.id);
		await runInDurableObject(rawStub, async (_i, state) => {
			const jobs = state.storage.sql
				.exec<{ payload: string }>("SELECT payload FROM job WHERE kind = 'vacation-reply'")
				.toArray();
			expect(jobs).toHaveLength(1);
			const firstJob = jobs[0];
			if (!firstJob) throw new Error("Missing vacation-reply job");
			const payload = JSON.parse(firstJob.payload) as {
				to: string;
				from: string;
				subject: string;
			};
			expect(payload.to).toBe("hannah@example.test");
			expect(payload.from).toBe("alex@household.test");
			expect(payload.subject).toBe("Away");

			const sent = state.storage.sql
				.exec<{ sender: string }>("SELECT sender FROM vacation_sent")
				.toArray();
			expect(sent).toEqual([{ sender: "hannah@example.test" }]);
		});
	});
});

describe("admin API parity, actionable health, calendars, forwards & Google exceptions", () => {
	it("exposes Identity/set signatures, SpamRule, and VacationResponse via /admin/api/jmap", async () => {
		const admin = {
			...(await accessHeaders()),
			origin: "https://mail.test",
			"content-type": "application/json",
		};
		const call = (methodCalls: unknown[]) =>
			appFetch("/admin/api/jmap", {
				method: "POST",
				headers: admin,
				body: JSON.stringify({ methodCalls }),
			});

		const idsRes = await (await call([["Identity/get", {}, "i"]])).json<{
			methodResponses: [string, { list: { id: string; email: string }[] }, string][];
		}>();
		const firstId = idsRes.methodResponses[0]?.[1].list[0]?.id;
		if (!firstId) throw new Error("Missing first identity");

		const setRes = await (
			await call([
				[
					"Identity/set",
					{
						update: {
							[firstId]: {
								name: "Alex M.",
								textSignature: "--\nAlex",
								htmlSignature: "<p>Alex</p>",
							},
						},
					},
					"u",
				],
				["Identity/get", { ids: [firstId] }, "g"],
				[
					"SpamRule/set",
					{
						create: {
							r1: {
								action: "allow",
								matchType: "domain",
								pattern: "trusted.test",
							},
						},
					},
					"sr",
				],
				["VacationResponse/get", { ids: ["singleton"] }, "vr"],
			])
		).json<{ methodResponses: [string, Record<string, unknown>, string][] }>();

		expect(setRes.methodResponses[0]?.[1]).toMatchObject({
			updated: { [firstId]: null },
		});
		expect(setRes.methodResponses[1]?.[1]).toMatchObject({
			list: [
				{
					id: firstId,
					name: "Alex M.",
					textSignature: "--\nAlex",
					htmlSignature: "<p>Alex</p>",
				},
			],
		});
		expect(setRes.methodResponses[2]?.[0]).toBe("SpamRule/set");
		expect(setRes.methodResponses[3]?.[0]).toBe("VacationResponse/get");
	});

	it("supports health drilldown, retry-dead safety, forwards dismiss, Google exception dismiss, epochs & calendar CRUD", async () => {
		const admin = {
			...(await accessHeaders()),
			origin: "https://mail.test",
			"content-type": "application/json",
		};
		const stub = accountStub(env);
		await stub.mailAdmin();
		const rawStub = env.ACCOUNT.get(stub.id);

		// Seed dead jobs (one safe background job + one unsafe 'send' job), an unknown forward, and a Google exception.
		await runInDurableObject(rawStub, async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO job(kind,due_at,payload,state,last_error) VALUES('triage-classify',0,'{}','dead','timeout')",
			);
			state.storage.sql.exec(
				"INSERT INTO job(kind,due_at,payload,state,last_error) VALUES('send',0,'{}','dead','ambiguous')",
			);
			state.storage.sql.exec(
				"INSERT INTO email(id,thread_id,blob_id,size,received_at,subject,from_addr,preview,parsed) VALUES('e-fwd','t-fwd','b-fwd',10,1700000000000,'Invoice 42','billing@example.test','preview','{}')",
			);
			state.storage.sql.exec(
				"INSERT INTO route_delivery(email_id,rule_id,destination,attempted_at,status) VALUES('e-fwd','rule-1','archive@example.test',1700000001000,'unknown')",
			);
			state.storage.sql.exec(
				"INSERT INTO route_delivery(email_id,rule_id,destination,attempted_at,status) VALUES('e-fwd','rule-2','backup@example.test',1700000002000,'unknown')",
			);
			state.storage.sql.exec(
				"INSERT INTO gmail_source(id,subject,email,mode,status) VALUES('src1','sub1','alex@example.test','sync','active')",
			);
			state.storage.sql.exec(
				"INSERT INTO gmail_item(source,remote_id,email_id,labels,status,inventory,size) VALUES('src1','rem-1','e-fwd','[]','oversize',1,1000)",
			);
		});

		// Health breakdown.
		const health = await (await appFetch("/admin/api/health", { headers: admin })).json<{
			mailboxes: {
				accountId: string;
				deadJobs: number;
				unknownForwards: number;
			}[];
		}>();
		expect(health.mailboxes[0]).toMatchObject({
			accountId: "alex",
			deadJobs: 2,
			unknownForwards: 2,
		});

		// Retry dead jobs: requeues triage-classify ONLY, leaves send untouched.
		const retried = await (
			await appFetch("/admin/api/jobs/retry-dead", {
				method: "POST",
				headers: admin,
				body: JSON.stringify({}),
			})
		).json<{ requeued: number }>();
		expect(retried.requeued).toBe(1);
		await runInDurableObject(rawStub, async (_i, state) => {
			const sendState = state.storage.sql
				.exec<{ state: string }>("SELECT state FROM job WHERE kind='send'")
				.toArray()[0]?.state;
			expect(sendState).toBe("dead");
		});

		// Unknown forwards list + single dismiss + dismiss all.
		const fwds = await (await appFetch("/admin/api/forwards/unknown", { headers: admin })).json<{
			total: number;
			items: {
				emailId: string;
				subject: string;
				sender: string;
				ruleId: string;
				destination: string;
				at: number;
			}[];
		}>();
		expect(fwds.total).toBe(2);
		expect(fwds.items).toHaveLength(2);
		expect(fwds.items[0]).toMatchObject({
			emailId: "e-fwd",
			subject: "Invoice 42",
			sender: "billing@example.test",
		});
		expect(
			(
				await appFetch("/admin/api/forwards/dismiss", {
					method: "POST",
					headers: admin,
					body: JSON.stringify({
						emailId: "e-fwd",
						ruleId: "rule-1",
						destination: "archive@example.test",
						at: 1700000001000,
					}),
				})
			).status,
		).toBe(204);
		const dismissAll = await (
			await appFetch("/admin/api/forwards/dismiss", {
				method: "POST",
				headers: admin,
				body: JSON.stringify({ all: true }),
			})
		).json<{ dismissed: number }>();
		expect(dismissAll.dismissed).toBe(1);

		// Google exception listing enrichment + dismiss.
		const googleStatus = (await stub.googleMember({ kind: "status" })) as unknown as {
			exceptions: {
				source: string;
				remoteId: string;
				subject: string | null;
				sender: string | null;
			}[];
		};
		expect(googleStatus.exceptions).toContainEqual(
			expect.objectContaining({
				source: "src1",
				remoteId: "rem-1",
				subject: "Invoice 42",
				sender: "billing@example.test",
			}),
		);
		const dismissedExc = await (
			await appFetch("/admin/api/google/exceptions/dismiss", {
				method: "POST",
				headers: admin,
				body: JSON.stringify({ source: "src1", remoteId: "rem-1" }),
			})
		).json<{ dismissed: number }>();
		expect(dismissedExc.dismissed).toBe(1);

		// Recovery epochs endpoint.
		const epochs = await (await appFetch("/admin/api/recovery/epochs", { headers: admin })).json<{
			currentEpoch: string | null;
			epochs: unknown[];
		}>();
		expect(Array.isArray(epochs.epochs)).toBe(true);

		// Calendar CRUD: create, rename/recolor, delete extra, refuse deleting sole calendar.
		const createdCal = await (
			await appFetch("/admin/api/calendars", {
				method: "POST",
				headers: admin,
				body: JSON.stringify({ name: "Projects", color: "#2266aa" }),
			})
		).json<{ id: string }>();
		expect(createdCal.id).toBeTruthy();

		const updatedCal = await (
			await appFetch(`/admin/api/calendars/${createdCal.id}`, {
				method: "PUT",
				headers: admin,
				body: JSON.stringify({ name: "Work Projects", color: "#cc4422" }),
			})
		).json<{ name: string; color: string }>();
		expect(updatedCal).toMatchObject({
			name: "Work Projects",
			color: "#cc4422",
		});

		expect(
			(
				await appFetch(`/admin/api/calendars/${createdCal.id}`, {
					method: "DELETE",
					headers: admin,
				})
			).status,
		).toBe(204);

		// Remaining default calendar cannot be deleted.
		const calState = await (await appFetch("/admin/api/calendar", { headers: admin })).json<{
			calendars: { id: string }[];
		}>();
		const lastCalId = calState.calendars[0]?.id;
		expect(lastCalId).toBeTruthy();
		expect(
			(
				await appFetch(`/admin/api/calendars/${lastCalId}`, {
					method: "DELETE",
					headers: admin,
				})
			).status,
		).toBe(409);
	});
});

describe("WebSocket single-use ticket authentication", () => {
	it("issues a single-use ticket and rejects replay", async () => {
		const res = await appFetch("/jmap/ws-ticket", {
			method: "POST",
			headers: { authorization: "Bearer test-token" },
		});
		expect(res.status).toBe(200);
		const { ticket } = await res.json<{ ticket: string }>();
		expect(ticket.length).toBeGreaterThan(10);

		const first = await appFetch(`/jmap/ws?ticket=${encodeURIComponent(ticket)}`, {
			headers: { upgrade: "websocket" },
		});
		expect(first.status).toBe(101);
		first.webSocket?.accept();
		first.webSocket?.close();

		// Replaying the same ticket is refused.
		const replay = await appFetch(`/jmap/ws?ticket=${encodeURIComponent(ticket)}`, {
			headers: { upgrade: "websocket" },
		});
		expect(replay.status).toBe(401);
	});
});

describe("Webmail & Admin UI Tier 0 fixes", () => {
	it("preserves HTML formatting when saving rich drafts", async () => {
		const client = await testClient();
		const boxes = await mailboxes(client);
		const drafts = boxes.find((m) => m.role === "drafts")?.id ?? "";
		const [identity] = await identities(client);
		if (!identity) throw new Error("Missing test identity");

		const saved = await saveDraft(client, drafts, {
			identity,
			to: recipients("hannah@example.test"),
			cc: [],
			bcc: [],
			subject: "Rich draft",
			text: "Hello bold world",
			html: "<p>Hello <strong>bold</strong> world</p>",
			inReplyTo: [],
			references: [],
			attachments: [],
		});
		const loaded = await message(client, saved.id);
		expect(loaded.textBody?.length).toBeGreaterThan(0);
		expect(loaded.htmlBody?.length).toBeGreaterThan(0);
		const htmlPartId = loaded.htmlBody?.[0]?.partId ?? "";
		expect(loaded.bodyValues?.[htmlPartId]?.value).toContain("<strong>bold</strong>");
	});

	it("flags spoofed URL display text and punycode hosts in suspiciousLink", () => {
		expect(suspiciousLink(new URL("https://evil.test/login"), "https://bank.test/login")).toBe(
			true,
		);
		expect(suspiciousLink(new URL("https://xn--pypal-4ve.test/"), "PayPal")).toBe(true);
		expect(suspiciousLink(new URL("https://docs.example.test/guide"), "Read the guide")).toBe(
			false,
		);
		expect(
			suspiciousLink(new URL("https://docs.example.test/guide"), "https://docs.example.test/guide"),
		).toBe(false);
	});

	it("exposes single-user Apps, Google connections, Open mail, and disables sole passkey Delete in Admin UI", async () => {
		const admin = { ...(await accessHeaders()), origin: "https://mail.test" };
		const page = await (await appFetch("/admin/", { headers: admin })).text();
		expect(page).toContain('href="/admin/#apps"');
		expect(page).toContain('href="/admin/google/"');
		expect(page).toContain('data-theme="dark"');

		// Verify Open mail shortcut, sole passkey Delete guard, Calendar Sync Label fix, and Split Editor dirty guard in ADMIN_JS.
		expect(ADMIN_JS).toContain('"/webmail/"');
		expect(ADMIN_JS).toContain("Keep at least one passkey");
		expect(ADMIN_JS).toContain("createBtn.disabled");
		expect(ADMIN_JS).toContain("Discard unsaved changes?");
	});
});

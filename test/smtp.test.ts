// SMTP relays per send-as address: the client against a scripted relay, and the
// outbound state machine's handling of its outcomes.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { checkServerSetting, smtpRoutes } from "../src/account/config";
import { runSend, type SmtpDeps } from "../src/account/outbound";
import {
	dotStuff,
	type SmtpRoute,
	type SmtpSocket,
	smtpSend,
	smtpVerify,
} from "../src/account/smtp";
import {
	createSmtpServer,
	deleteSmtpServer,
	listEnvSmtpSecrets,
	listSmtpServers,
	normalizeSmtpHost,
	parseSmtpServerRef,
	resolveSmtpServer,
	sealSmtpPassword,
	smtpServerRouteRef,
	unsealSmtpPassword,
	updateSmtpServer,
} from "../src/account/smtp-servers";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { ADMIN_JS } from "../src/admin/app";
import { newId } from "../src/util/ids";
import { accessHeaders } from "./helpers";

const ROUTE: SmtpRoute = {
	host: "smtp.gmail.com",
	port: 587,
	username: "alex@second.test",
};
/** The SMTP_SECONDARY secret: the relay and its password. */
const SECRET = JSON.stringify({ ...ROUTE, password: "app-password" });

interface Script {
	/** Reply to each command line; default 250 OK. */
	on?: (line: string) => string | null;
	/** Reply after the final dot; null hangs up instead. */
	afterData?: string | null;
}

/** A relay that answers like smtp.gmail.com and records what it got. */
function relay(script: Script = {}) {
	const log: string[] = [];
	let data = "";
	let tls = false;
	const make = (): SmtpSocket => {
		let ctl!: ReadableStreamDefaultController<Uint8Array>;
		let closed = false;
		const readable = new ReadableStream<Uint8Array>({
			start: (c) => {
				ctl = c;
			},
		});
		const send = (s: string) => {
			if (!closed) ctl.enqueue(new TextEncoder().encode(s));
		};
		const hangUp = () => {
			if (!closed) ctl.close();
			closed = true;
		};
		let inData = false;
		let buf = "";
		const writable = new WritableStream<Uint8Array>({
			write: async (chunk) => {
				buf += new TextDecoder().decode(chunk);
				for (;;) {
					if (inData) {
						const end = buf.indexOf("\r\n.\r\n");
						if (end < 0) return;
						data = buf.slice(0, end + 2);
						buf = buf.slice(end + 5);
						inData = false;
						log.push("<data>");
						if (script.afterData === null) {
							hangUp();
							return;
						}
						send(`${script.afterData ?? "250 2.0.0 OK queued"}\r\n`);
						continue;
					}
					const i = buf.indexOf("\r\n");
					if (i < 0) return;
					const line = buf.slice(0, i);
					buf = buf.slice(i + 2);
					log.push(line.startsWith("AUTH PLAIN") ? "AUTH PLAIN ***" : line);
					const custom = script.on?.(line);
					if (custom) send(`${custom}\r\n`);
					else if (line.startsWith("EHLO"))
						send(
							tls
								? "250-smtp.gmail.com\r\n250-AUTH PLAIN XOAUTH2\r\n250 SMTPUTF8\r\n"
								: "250-smtp.gmail.com\r\n250-STARTTLS\r\n250 SMTPUTF8\r\n",
						);
					else if (line === "STARTTLS") send("220 2.0.0 Ready to start TLS\r\n");
					else if (line.startsWith("AUTH")) send("235 2.7.0 Accepted\r\n");
					else if (line === "DATA") {
						inData = true;
						send("354 Go ahead\r\n");
					} else if (line === "QUIT") send("221 bye\r\n");
					else send("250 OK\r\n");
				}
			},
		});
		if (!tls) send("220 smtp.gmail.com ESMTP\r\n");
		return {
			readable,
			writable,
			close: async () => hangUp(),
			startTls: () => {
				tls = true;
				log.push("<tls>");
				hangUp();
				return make();
			},
		};
	};
	return { connect: () => make(), log, data: () => data };
}

const MIME = new TextEncoder().encode(
	"From: alex@second.test\r\nTo: ann@example.com\r\nSubject: Hi\r\n\r\n.leading dot\r\nok\r\n",
);

describe("SMTP client", () => {
	it("submits over STARTTLS with AUTH PLAIN and dot-stuffs the body", async () => {
		const r = relay();
		await smtpSend(
			r.connect,
			ROUTE,
			"pw",
			"alex@second.test",
			["ann@example.com"],
			MIME,
			"mail.test",
		);
		expect(r.log).toEqual([
			"EHLO mail.test",
			"STARTTLS",
			"<tls>",
			"EHLO mail.test",
			"AUTH PLAIN ***",
			"MAIL FROM:<alex@second.test>",
			"RCPT TO:<ann@example.com>",
			"DATA",
			"<data>",
			"QUIT",
		]);
		expect(r.data()).toContain("\r\n..leading dot\r\n");
		expect(new TextDecoder().decode(dotStuff(new TextEncoder().encode("a\n.b")))).toBe(
			"a\r\n..b\r\n.\r\n",
		);
	});

	it("reports a refusal before DATA as definite and a lost reply after it as unknown", async () => {
		const refused = relay({
			on: (l) => (l.startsWith("AUTH") ? "535 5.7.8 Username and Password not accepted" : null),
		});
		await expect(
			smtpSend(refused.connect, ROUTE, "pw", "alex@second.test", ["a@example.com"], MIME, "m"),
		).rejects.toMatchObject({ definite: true, message: expect.stringContaining("535") });

		const hungUp = relay({ afterData: null });
		await expect(
			smtpSend(hungUp.connect, ROUTE, "pw", "alex@second.test", ["a@example.com"], MIME, "m"),
		).rejects.toMatchObject({ definite: false, message: expect.stringMatching(/^unknown:/) });

		const garbled = relay({ afterData: "" });
		// An empty reply line is malformed: the message went out, so the outcome is unknown.
		await expect(
			smtpSend(garbled.connect, ROUTE, "pw", "alex@second.test", ["a@example.com"], MIME, "m", 500),
		).rejects.toMatchObject({ definite: false });
	});
});

describe("server.smtpRoutes", () => {
	it("validates routes and only allows SMTP_* secrets", async () => {
		await runInDurableObject(namedStub(env, "smtp-cfg"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const ok = { "alex@second.test": "SMTP_SECONDARY" };
			expect(checkServerSetting(store, "server.smtpRoutes", ok)).toBeNull();
			for (const bad of [
				{ "alex@second.test": "JMAP_TOKEN" },
				{ "alex@second.test": { ...ROUTE, secret: "SMTP_SECONDARY" } },
				{ "Alex@second.test": "SMTP_SECONDARY" },
				["SMTP_SECONDARY"],
			])
				expect(checkServerSetting(store, "server.smtpRoutes", bad)).toMatchObject({
					type: "invalidProperties",
				});
			expect(smtpRoutes(store)).toEqual({});
		});
	});
});

describe("runSend through a relay", () => {
	async function submit(store: Store, bucket: R2Bucket): Promise<string> {
		const raw = new TextEncoder().encode(
			[
				"From: Alex <alex@second.test>",
				"To: ann@example.com",
				"Subject: Pitch follow-up",
				"Message-ID: <draft-1@second.test>",
				"Date: Sun, 06 Dec 2026 10:00:00 +0000",
				"Content-Type: text/plain; charset=utf-8",
				"",
				"Thanks for the call.",
				"",
			].join("\r\n"),
		);
		const blobId = await writeBlob(bucket, raw);
		const id = newId("s");
		store.run(
			`INSERT INTO outbox (id, email_id, identity_id, envelope, blob_id, state, created_at, send_at, thread_id)
			 VALUES (?, 'e-none', 'i-none', ?, ?, 'queued', ?, ?, 't-none')`,
			id,
			JSON.stringify({
				mailFrom: { email: "alex@second.test", parameters: null },
				rcptTo: [{ email: "ann@example.com", parameters: null }],
			}),
			blobId,
			Date.now(),
			Date.now(),
		);
		return id;
	}

	const deps = (store: Store, smtp: SmtpDeps) => ({
		store,
		bucket: env.BLOBS,
		email: {
			send: () => {
				throw new Error("Email Service must not be used for a routed address");
			},
		} as unknown as SendEmail,
		sendEnabled: true,
		smtp,
	});

	it("sends routed mail through the relay and records the Message-ID it gave", async () => {
		await runInDurableObject(namedStub(env, "smtp-send"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const r = relay();
			const smtp: SmtpDeps = {
				connect: r.connect,
				secret: (n) => (n === "SMTP_SECONDARY" ? SECRET : undefined),
				routes: { "alex@second.test": "SMTP_SECONDARY" },
				ehlo: "mail.test",
			};
			const id = await submit(store, env.BLOBS);
			expect(await runSend(deps(store, smtp), id)).toBe(true);
			const row = store.one<{ state: string; cf_message_id: string }>(
				"SELECT state, cf_message_id FROM outbox WHERE id = ?",
				id,
			);
			expect(row?.state).toBe("accepted");
			expect(row?.cf_message_id).toMatch(/^<m[0-9a-z]+@second\.test>$/);
			expect(r.data()).toContain(`Message-ID: ${row?.cf_message_id}`);
			expect(r.data()).not.toMatch(/^Bcc:/im);

			// A missing secret fails the send before anything goes out.
			const id2 = await submit(store, env.BLOBS);
			await runSend(deps(store, { ...smtp, secret: () => undefined }), id2);
			expect(
				store.one<{ state: string; error: string }>(
					"SELECT state, error FROM outbox WHERE id = ?",
					id2,
				),
			).toMatchObject({ state: "failed", error: expect.stringContaining("SMTP_SECONDARY") });

			// No reply after the data: unknown, never retried.
			const id3 = await submit(store, env.BLOBS);
			const lost = relay({ afterData: null });
			await runSend(deps(store, { ...smtp, connect: lost.connect }), id3);
			expect(
				store.one<{ state: string }>("SELECT state FROM outbox WHERE id = ?", id3)?.state,
			).toBe("unknown");

			// Gmail's daily limit defers instead of failing.
			const id4 = await submit(store, env.BLOBS);
			const limited = relay({
				on: (l) =>
					l.startsWith("MAIL FROM") ? "550 5.4.5 Daily user sending limit exceeded" : null,
			});
			expect(await runSend(deps(store, { ...smtp, connect: limited.connect }), id4)).toBeTypeOf(
				"number",
			);
			expect(
				store.one<{ state: string }>("SELECT state FROM outbox WHERE id = ?", id4)?.state,
			).toBe("queued");
		});
	});
});

describe("smtpVerify", () => {
	it("authenticates over STARTTLS and implicit TLS without sending mail, and surfaces 535", async () => {
		const starttls = relay();
		await smtpVerify(starttls.connect, ROUTE, "pw", "mail.test");
		expect(starttls.log).toEqual([
			"EHLO mail.test",
			"STARTTLS",
			"<tls>",
			"EHLO mail.test",
			"AUTH PLAIN ***",
			"QUIT",
		]);

		const implicit = relay();
		await smtpVerify(implicit.connect, { ...ROUTE, port: 465 }, "pw", "mail.test");
		expect(implicit.log).toEqual(["EHLO mail.test", "AUTH PLAIN ***", "QUIT"]);

		const badAuth = relay({
			on: (l) => (l.startsWith("AUTH") ? "535 5.7.8 Bad credentials" : null),
		});
		await expect(smtpVerify(badAuth.connect, ROUTE, "wrong", "mail.test")).rejects.toMatchObject({
			definite: true,
			message: expect.stringContaining("535"),
		});
	});
});

describe("admin-managed SMTP servers and shared routes", () => {
	it("seals passwords, rejects private hosts, and enforces host-change password + in-use rules", async () => {
		const sealed = await sealSmtpPassword("key-a", "super-secret");
		expect(sealed).toMatch(/^v1\./);
		expect(sealed).not.toContain("super-secret");
		expect(await unsealSmtpPassword("key-a", sealed)).toBe("super-secret");
		expect(await unsealSmtpPassword("key-b", sealed)).toBeNull();
		expect(await unsealSmtpPassword(undefined, sealed)).toBeNull();

		expect(normalizeSmtpHost("SMTP.Gmail.com.")).toBe("smtp.gmail.com");
		for (const bad of ["localhost", "127.0.0.1", "mail.local", "relay.internal", "not a host"]) {
			expect(normalizeSmtpHost(bad)).toBeNull();
		}

		await runInDurableObject(namedStub(env, "smtp-servers-crud"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			await expect(
				createSmtpServer(
					store,
					undefined,
					{ name: "Gmail", host: "smtp.gmail.com", port: 465, username: "a@b.com", password: "pw" },
					{},
				),
			).rejects.toThrow("MAIL_SMTP_KEY is not set");

			const created = await createSmtpServer(
				store,
				"key-a",
				{
					name: "Gmail Secondary",
					host: "smtp.gmail.com",
					port: 465,
					username: "alex@second.test",
					password: "pw1",
				},
				{},
			);
			expect(created.hasPassword).toBe(true);
			expect(created.routeRef).toBe(`server:${created.id}`);
			expect(JSON.stringify(created)).not.toContain("pw1");

			// Renaming or changing port/username keeps the sealed password when host is unchanged.
			const updated = await updateSmtpServer(
				store,
				"key-a",
				created.id,
				{
					name: "Gmail Workspace",
					host: "smtp.gmail.com",
					port: 587,
					username: "alex@second.test",
				},
				{},
			);
			expect(updated?.name).toBe("Gmail Workspace");
			expect(updated?.port).toBe(587);
			expect(await resolveSmtpServer(store, "key-a", created.id)).toMatchObject({
				route: { host: "smtp.gmail.com", port: 587, username: "alex@second.test" },
				password: "pw1",
			});

			// Changing host without re-entering password is refused.
			await expect(
				updateSmtpServer(
					store,
					"key-a",
					created.id,
					{
						name: "Other",
						host: "smtp.fastmail.com",
						port: 465,
						username: "alex@second.test",
					},
					{},
				),
			).rejects.toThrow("password is required when changing host");

			// Changing host with a new password succeeds and re-seals.
			await updateSmtpServer(
				store,
				"key-a",
				created.id,
				{
					name: "Fastmail",
					host: "smtp.fastmail.com",
					port: 465,
					username: "alex@second.test",
					password: "pw2",
				},
				{},
			);
			expect(await resolveSmtpServer(store, "key-a", created.id)).toMatchObject({
				route: { host: "smtp.fastmail.com", port: 465, username: "alex@second.test" },
				password: "pw2",
			});

			// Route validation accepts server:<id> only when the row exists.
			const routes = {
				"alex@second.test": created.routeRef,
				"founders@second.test": created.routeRef,
			};
			expect(checkServerSetting(store, "server.smtpRoutes", routes)).toBeNull();
			expect(
				checkServerSetting(store, "server.smtpRoutes", {
					"alex@second.test": "server:srnonexistent1234567890",
				}),
			).toMatchObject({ type: "invalidProperties" });

			// Multiple addresses share one server; cannot delete while routed.
			expect(listSmtpServers(store, routes)[0]?.addressesCount).toBe(2);
			expect(deleteSmtpServer(store, created.id, routes)).toBe("inUse");
			expect(deleteSmtpServer(store, created.id, {})).toBeNull();
			expect(listSmtpServers(store, {})).toEqual([]);
		});

		const envList = listEnvSmtpSecrets(
			{
				SMTP_SECONDARY: SECRET,
				SMTP_BROKEN: "not-json",
				MAIL_SMTP_KEY: "never-listed-as-relay",
				JMAP_TOKEN: "never-listed",
			},
			{ "alex@second.test": "SMTP_SECONDARY" },
		);
		expect(envList).toEqual([
			{
				id: "SMTP_BROKEN",
				routeRef: "SMTP_BROKEN",
				name: "SMTP_BROKEN",
				host: null,
				port: null,
				username: null,
				error: "is not JSON",
				addressesCount: 0,
			},
			{
				id: "SMTP_SECONDARY",
				routeRef: "SMTP_SECONDARY",
				name: "SMTP_SECONDARY",
				host: "smtp.gmail.com",
				port: 587,
				username: "alex@second.test",
				error: null,
				addressesCount: 1,
			},
		]);
		expect(JSON.stringify(envList)).not.toContain("app-password");
	});

	it("routes multiple addresses through one shared admin-managed server and fails cleanly if unsealed", async () => {
		await runInDurableObject(namedStub(env, "smtp-shared-send"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const srv = await createSmtpServer(
				store,
				"key-a",
				{
					name: "Gmail Shared",
					host: "smtp.gmail.com",
					port: 587,
					username: "alex@second.test",
					password: "shared-app-password",
				},
				{},
			);
			const ref = smtpServerRouteRef(srv.id);
			const submitFrom = async (fromAddr: string) => {
				const raw = new TextEncoder().encode(
					[
						`From: Alex <${fromAddr}>`,
						"To: ann@example.com",
						"Subject: Hello",
						`Message-ID: <draft-${newId("x")}@second.test>`,
						"Date: Fri, 11 Dec 2026 15:00:00 +0000",
						"Content-Type: text/plain; charset=utf-8",
						"",
						"Body",
						"",
					].join("\r\n"),
				);
				const blobId = await writeBlob(env.BLOBS, raw);
				const id = newId("s");
				store.run(
					`INSERT INTO outbox (id, email_id, identity_id, envelope, blob_id, state, created_at, send_at, thread_id)
					 VALUES (?, 'e-none', 'i-none', ?, ?, 'queued', ?, ?, 't-none')`,
					id,
					JSON.stringify({
						mailFrom: { email: fromAddr, parameters: null },
						rcptTo: [{ email: "ann@example.com", parameters: null }],
					}),
					blobId,
					Date.now(),
					Date.now(),
				);
				return id;
			};

			const r1 = relay();
			const makeSmtp = (connectFn: () => SmtpSocket, key: string | undefined): SmtpDeps => ({
				connect: connectFn,
				secret: () => undefined,
				resolve: async (target) => {
					const id = parseSmtpServerRef(target);
					if (!id) return { error: `bad ref ${target}` };
					return resolveSmtpServer(store, key, id);
				},
				routes: {
					"alex@second.test": ref,
					"founders@second.test": ref,
				},
				ehlo: "mail.test",
			});

			const sendDeps = (smtp: SmtpDeps) => ({
				store,
				bucket: env.BLOBS,
				email: {
					send: () => {
						throw new Error("Email Service must not be used");
					},
				} as unknown as SendEmail,
				sendEnabled: true,
				smtp,
			});

			const id1 = await submitFrom("alex@second.test");
			expect(await runSend(sendDeps(makeSmtp(r1.connect, "key-a")), id1)).toBe(true);
			expect(r1.log).toContain("MAIL FROM:<alex@second.test>");

			const r2 = relay();
			const id2 = await submitFrom("founders@second.test");
			expect(await runSend(sendDeps(makeSmtp(r2.connect, "key-a")), id2)).toBe(true);
			expect(r2.log).toContain("MAIL FROM:<founders@second.test>");

			// Wrong MAIL_SMTP_KEY fails definitely without sending.
			const id3 = await submitFrom("alex@second.test");
			await runSend(sendDeps(makeSmtp(r2.connect, "wrong-key")), id3);
			expect(
				store.one<{ state: string; error: string }>(
					"SELECT state, error FROM outbox WHERE id = ?",
					id3,
				),
			).toMatchObject({ state: "failed", error: expect.stringContaining("could not be unsealed") });

			// Missing smtp_server_secret (after a restore) fails definitely with clear guidance.
			store.run("DELETE FROM smtp_server_secret WHERE server_id = ?", srv.id);
			const id4 = await submitFrom("alex@second.test");
			await runSend(sendDeps(makeSmtp(r2.connect, "key-a")), id4);
			expect(
				store.one<{ state: string; error: string }>(
					"SELECT state, error FROM outbox WHERE id = ?",
					id4,
				),
			).toMatchObject({
				state: "failed",
				error: expect.stringContaining("needs its password re-entered"),
			});
		});
	});

	it("manages SMTP servers and sending addresses through the admin API and ships valid admin JS", async () => {
		// Ensure ADMIN_JS has no syntax errors inside the template string.
		expect(() => new Function(ADMIN_JS)).not.toThrow();

		const headers = {
			...(await accessHeaders()),
			origin: "https://mail.test",
			"content-type": "application/json",
		};
		const callAdmin = (path: string, init?: RequestInit) =>
			exports.default.fetch(new Request(`https://mail.test${path}`, init));

		const initialRes = await callAdmin("/admin/api/mail", { headers });
		expect(initialRes.status).toBe(200);
		const initial = (await initialRes.json()) as {
			sealEnabled: boolean;
			sendAs: string[];
			servers: unknown[];
		};
		expect(initial.sealEnabled).toBe(true);
		expect(initial.sendAs).toEqual(["alex@household.test", "alex@second.test"]);

		const createRes = await callAdmin("/admin/api/smtp-servers", {
			method: "POST",
			headers,
			body: JSON.stringify({
				name: "Google Workspace",
				host: "smtp.gmail.com",
				port: 465,
				username: "alex@second.test",
				password: "app-password-secret",
			}),
		});
		expect(createRes.status).toBe(201);
		const created = (await createRes.json()) as { id: string; routeRef: string; name: string };
		expect(created.name).toBe("Google Workspace");
		expect(created.routeRef).toBe(`server:${created.id}`);
		expect(JSON.stringify(created)).not.toContain("app-password-secret");

		// Route two send-as addresses to the same server through /admin/api/jmap.
		const jmapRes = await callAdmin("/admin/api/jmap", {
			method: "POST",
			headers,
			body: JSON.stringify({
				methodCalls: [
					[
						"Setting/set",
						{
							create: {
								a: {
									key: "server.sendAs",
									value: ["alex@household.test", "alex@second.test", "team@second.test"],
								},
								r: {
									key: "server.smtpRoutes",
									value: {
										"alex@second.test": created.routeRef,
										"team@second.test": created.routeRef,
									},
								},
							},
						},
						"0",
					],
				],
			}),
		});
		expect(jmapRes.status).toBe(200);
		const jmapJson = (await jmapRes.json()) as {
			methodResponses: [string, { created?: Record<string, { id: string }> }, string][];
		};
		const routesId = jmapJson.methodResponses[0]?.[1]?.created?.r?.id;
		expect(routesId).toBeTruthy();

		// Cannot delete a server still assigned to an address.
		const delBusy = await callAdmin(`/admin/api/smtp-servers/${created.id}`, {
			method: "DELETE",
			headers: { ...(await accessHeaders()), origin: "https://mail.test" },
		});
		expect(delBusy.status).toBe(409);

		// Clear routes, then delete succeeds.
		const clearRes = await callAdmin("/admin/api/jmap", {
			method: "POST",
			headers,
			body: JSON.stringify({
				methodCalls: [["Setting/set", { update: { [routesId as string]: { value: {} } } }, "0"]],
			}),
		});
		expect(clearRes.status).toBe(200);

		const delOk = await callAdmin(`/admin/api/smtp-servers/${created.id}`, {
			method: "DELETE",
			headers: { ...(await accessHeaders()), origin: "https://mail.test" },
		});
		expect(delOk.status).toBe(204);
	});
});

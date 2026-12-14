// SPDX-License-Identifier: AGPL-3.0-only
import { createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { b64urlEncode, unsealEnrollPayload } from "../src/access-provision";
import { accountStub } from "../src/account/stub";
import { directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";
import { accessHeaders, authenticator } from "./helpers";

it.each([true, false])("enrolls courier-home (first passkey: %s)", async (first) => {
	await reset();
	const id = "courier-home",
		email = "sam+home@example.org",
		sub = "home",
		service = "device.access";
	const dir = directory(env);
	const owner = await dir.human("sam@example.org", "sam");
	if (!owner) throw Error("Missing owner");
	const change = await dir.plan(
		owner,
		{
			op: "sharedInbox",
			id: "family",
			address: "family@household.test",
			members: [
				{
					member: id,
					role: "organize",
					create: { address: "home@household.test", login: email },
				},
				{ member: "sam", role: "organize" },
			],
		},
		owner.version,
	);
	await dir.apply("sam", change.id);
	const device = await authenticator();
	const stub = accountStub(await mailbox(env, id));
	if (!first) {
		const registration = await stub.passkeyChallenge("register");
		await stub.passkeyRegister(await device.register(registration.challenge));
	}
	const config = {
		...env,
		COURIER_CALLBACK_SCHEMES: "org.example.review",
		CF_ACCOUNT_ID: "fixture",
		CF_ACCESS_PROVISION_TOKEN: "fixture",
		CF_ACCESS_DEVICE_POLICY_ID: "devices",
	};
	const human = await accessHeaders({ email, sub, aud: ["root"] });
	const edge = await accessHeaders({ email: "", common_name: service, aud: ["root"] });
	async function call(
		path: string,
		headers: Record<string, string>,
		form?: Record<string, string> | string,
		overrides: Partial<Env> = {},
	) {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties<unknown>>(
				new URL(path, env.PUBLIC_ORIGIN).href,
				{
					redirect: "manual",
					headers,
					...(form
						? {
								method: "POST",
								body: typeof form === "string" ? form : new URLSearchParams(form),
							}
						: {}),
				},
			),
			{ ...config, ...overrides },
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return response;
	}
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const state = "enrollment-fixture",
		verifier = "x".repeat(43),
		redirect = "org.example.review:/oauth/callback";
	const params = new URLSearchParams({
		state,
		redirect_uri: redirect,
		code_challenge: b64urlEncode(
			new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
		),
		pub: b64urlEncode(
			new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
		),
	});
	const start = `/enroll?${params}`;
	const admin = {
		...(await accessHeaders({ email, sub })),
		"content-type": "application/json",
		origin: env.PUBLIC_ORIGIN,
	};
	const setupOff = { CF_ACCESS_PROVISION_TOKEN: "" };
	const resume = "/enroll?resume";
	const page = await call(start, human);
	expect(page.status).toBe(200);
	const cookie = page.headers.get("set-cookie")?.split(";")[0] ?? "";
	const sessionHeaders = { ...human, cookie };
	let consent = await page.text();
	if (first) {
		expect(consent).toContain('href="/admin/#access/sign-ins/enroll"');
		expect(consent).not.toContain("Allow with passkey");
		const other = {
			...(await accessHeaders({ email: "sam@example.org", sub: "sam", aud: ["root"] })),
			cookie,
		};
		const off = await call(start, human, undefined, setupOff);
		expect(off.status).toBe(503);
		expect(await off.text()).toContain("Ask a server admin");
		expect(await (await call(start, other, undefined, setupOff)).text()).toContain(
			"Server → Integrations",
		);
		expect((await call(resume, sessionHeaders, undefined, setupOff)).status).toBe(503);
		expect((await call(resume, human)).status).toBe(400);
		expect((await call(resume, other)).status).toBe(400);
		expect(
			(await call(resume, sessionHeaders, undefined, { COURIER_CALLBACK_SCHEMES: "" })).status,
		).toBe(400);
		expect(
			(await call("/enroll", other, { handle: cookie.split("=")[1] ?? "", deny: "1" })).status,
		).toBe(400);
		const registration = await (await call("/admin/api/passkeys/options", admin, "{}")).json<{
			challenge: string;
		}>();
		const registered = await call(
			"/admin/api/passkeys",
			admin,
			JSON.stringify(await device.register(registration.challenge)),
		);
		expect(registered.status).toBe(201);
		const resumed = await call(resume, sessionHeaders);
		expect(resumed.status).toBe(200);
		expect(resumed.headers.get("set-cookie")).toBeNull();
		expect(resumed.headers.get("location")).toBeNull();
		const initialChallenge = /data-challenge="([^"]+)"/.exec(consent)?.[1];
		consent = await resumed.text();
		expect(/data-challenge="([^"]+)"/.exec(consent)?.[1]).not.toBe(initialChallenge);
		expect(await (await call("/admin/api/state", admin)).json()).toMatchObject({
			grants: [],
			passkeys: [{ id: device.id }],
		});
	} else {
		expect((await call(resume, sessionHeaders)).status).toBe(400);
	}
	expect(consent).toContain("home@household.test");
	expect(consent).toContain("Allow with passkey");
	expect(consent).not.toContain("Add a passkey");
	const challenge = /data-challenge="([^"]+)"/.exec(consent)?.[1];
	if (!challenge) throw Error("Missing passkey challenge");
	// Keep Cloudflare provisioning local while exercising Courier’s full sign-in flow.
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const { pathname } = new URL(String(input));
		if (pathname.endsWith("/service_tokens") && init?.method === "POST")
			return Response.json({
				success: true,
				result: { id: "test-device", client_id: service, client_secret: "fixture" },
			});
		if (pathname.endsWith("/policies/devices"))
			return Response.json({
				success: true,
				result: { id: "devices", name: "fixture devices", decision: "non_identity", include: [] },
			});
		throw Error("Unexpected management call");
	});
	let approved: Response;
	try {
		approved = await call(
			"/enroll",
			{ ...human, cookie },
			{
				handle: cookie.split("=")[1] ?? "",
				assertion: JSON.stringify(await device.assert(challenge)),
				decision: "approve",
			},
		);
	} finally {
		vi.unstubAllGlobals();
	}
	expect(approved.status).toBe(302);
	expect((await call(resume, sessionHeaders)).status).toBe(400);
	const callback = new URL(approved.headers.get("location") ?? "");
	const payload = await unsealEnrollPayload(
		callback.searchParams.get("sealed") ?? "",
		pair.privateKey,
		state,
	);
	expect(payload.accessClientId).toBe(service);
	const token = await call("/oauth/token", edge, {
		grant_type: "authorization_code",
		client_id: payload.oauthClientId,
		code: payload.code,
		code_verifier: verifier,
		redirect_uri: redirect,
	});
	expect(token.status).toBe(200);
	const { access_token } = await token.json<{ access_token: string }>();
	const authorization = `Bearer ${access_token}`;
	const session = await call("/.well-known/jmap", { ...edge, authorization });
	expect(session.status).toBe(200);
	expect(await session.json()).toMatchObject({
		username: id,
		accounts: { [id]: { isPersonal: true }, family: { isPersonal: false, isReadOnly: false } },
	});
	expect((await call("https://client.test/.well-known/jmap", { authorization })).status).toBe(401);
});

// Passkeys (src/passkeys.ts) and the admin page behind Cloudflare Access (src/admin/).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { ADMIN_JS } from "../src/admin/app";
import { B64URL } from "../src/admin/page";
import { derToRaw, newChallenge, registerPasskey, verifyPasskey } from "../src/passkeys";
import { accessHeaders, authenticator } from "./helpers";

const fetch = (path: string, init?: RequestInit) =>
	exports.default.fetch(new Request(`https://mail.test${path}`, init));

describe("Cloudflare Access on /admin/", () => {
	it("refuses requests without a valid Access JWT, and the account token", async () => {
		expect((await fetch("/admin/")).status).toBe(403);
		expect(
			(await fetch("/admin/api/state", { headers: { authorization: "Bearer test-token" } })).status,
		).toBe(403);
		for (const claims of [
			{ aud: ["other-app"] },
			{ exp: Math.floor(Date.now() / 1000) - 10 },
			{ iss: "https://evil.cloudflareaccess.com" },
		])
			expect(
				(await fetch("/admin/api/state", { headers: await accessHeaders(claims) })).status,
			).toBe(403);
		const good = await accessHeaders();
		const tampered = good["cf-access-jwt-assertion"]?.replace(/\.[^.]+$/, ".AAAA") ?? "";
		expect(
			(await fetch("/admin/api/state", { headers: { "cf-access-jwt-assertion": tampered } }))
				.status,
		).toBe(403);
		const page = await fetch("/admin/", { headers: good });
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
	});

	it("refuses a cross-site change even with the Access cookie's JWT", async () => {
		const res = await fetch("/admin/api/passkeys/options", {
			method: "POST",
			headers: { ...(await accessHeaders()), origin: "https://evil.example" },
		});
		expect(res.status).toBe(403);
	});
});

describe("passkeys", () => {
	it("starts passkey setup when the edge presents an empty POST as a body stream", async () => {
		const admin = { ...(await accessHeaders()), origin: "https://mail.test" };
		// Use the shipped request helper without starting the page's DOM code.
		const call = new Function("fetch", '"use strict"; return call;\n' + ADMIN_JS)(
			(path: string, init: RequestInit) =>
				fetch(path, {
					...init,
					headers: { ...admin, ...init.headers },
					body: init.body ?? new Uint8Array(0),
				}),
		);
		const options = await call("POST", "/admin/api/passkeys/options");
		expect(options.rp.id).toBe("mail.test");
		expect(options.challenge).toBeTruthy();
	});

	it("explains unavailable and interrupted passkey setup without saving a credential", async () => {
		const requests: string[] = [];
		const setup = new Function(
			"window",
			"navigator",
			"fetch",
			// Initialize the binary helpers, then stop before the page touches the DOM.
			ADMIN_JS.replace(B64URL, () => B64URL + "\nreturn addPasskey;"),
		);
		const fetchOptions = async (path: string) => {
			requests.push(path);
			return Response.json({
				challenge: "YWJj",
				user: { id: "lee", name: "lee@household.test" },
				exclude: [],
			});
		};
		await expect(setup({}, {}, fetchOptions)("Phone")).rejects.toThrow(/supports passkeys/);
		expect(requests).toEqual([]);
		const credentials = {
			create: async () => {
				throw new DOMException("Cancelled", "NotAllowedError");
			},
		};
		const add = setup({ PublicKeyCredential: true }, { credentials }, fetchOptions);
		await expect(add("Phone")).rejects.toThrow(/Try again/);
		expect(requests).toEqual(["/admin/api/passkeys/options"]);
	});

	it("continues the device request only after registration in the active setup view", async () => {
		// Run the shipped view with a stand-in for browser registration and the state reload.
		const view = new Function(
			"document",
			"location",
			"save",
			ADMIN_JS.slice(0, ADMIN_JS.indexOf("const gerror =")) +
				`
			S = {household:true, devices:true, grants:[], passkeys:[]};
			h = (tag, attrs, ...kids) => ({tag, ...attrs, kids, isConnected:true});
			icon = () => null;
			addPasskey = save;
			act = async fn => { await fn(); S.passkeys = [{}]; };
			copyBtn = () => null;
			return {signIns: VIEWS["access/sign-ins"], apps: VIEWS["apps/"]};
		`,
		);
		for (const mode of ["enroll", "security", "left"]) {
			const redirects: string[] = [];
			const location = {
				origin: "https://mail.test",
				hash: mode === "security" ? "#access/sign-ins" : "#access/sign-ins/enroll",
				replace: (url: string) => redirects.push(url),
			};
			const { signIns: render, apps } = view(
				{ getElementById: () => null, querySelector: () => null },
				location,
				() => {
					if (mode === "left") location.hash = "#mail";
				},
			);
			expect(JSON.stringify(apps())).toContain("/admin/server-qr.svg");
			const button = render()
				.body.flatMap((row: { kids?: unknown[] }) => row?.kids || [])
				.find((node: { tag?: string }) => node?.tag === "button");
			expect(button.kids).toEqual(["Add passkey"]);
			await button.onclick();
			expect(redirects).toEqual(mode === "enroll" ? ["/enroll?resume"] : []);
			if (mode === "enroll") {
				expect(render().body).toContainEqual(expect.objectContaining({ href: "/enroll?resume" }));
				expect(JSON.stringify(render().body)).not.toContain("Add passkey");
			}
		}
	});

	it("registers through the admin API, lists and deletes", async () => {
		const admin = { ...(await accessHeaders()), origin: "https://mail.test" };
		const a = await authenticator();
		const opts = (await (
			await fetch("/admin/api/passkeys/options", { method: "POST", headers: admin })
		).json()) as { challenge: string; rp: { id: string } };
		expect(opts.rp.id).toBe("mail.test");
		const reg = await fetch("/admin/api/passkeys", {
			method: "POST",
			headers: { ...admin, "content-type": "application/json" },
			body: JSON.stringify(await a.register(opts.challenge, "Laptop")),
		});
		expect(reg.status).toBe(201);
		// The challenge works once.
		const again = await fetch("/admin/api/passkeys", {
			method: "POST",
			headers: { ...admin, "content-type": "application/json" },
			body: JSON.stringify(await (await authenticator()).register(opts.challenge)),
		});
		expect(again.status).toBe(400);

		const state = (await (await fetch("/admin/api/state", { headers: admin })).json()) as {
			passkeys: { id: string; name: string }[];
		};
		expect(state.passkeys.find((p) => p.id === a.id)?.name).toBe("Laptop");
		const post = (path: string, data: unknown = {}) =>
			fetch("/admin/api/passkeys" + path, {
				method: "POST",
				headers: { ...admin, "content-type": "application/json" },
				body: JSON.stringify(data),
			});
		const second = await authenticator();
		const options = () =>
			post("/options").then((r) =>
				r.json<{ challenge: string; approval: { challenge: string } }>(),
			);
		const blocked = await options();
		expect((await post("", await second.register(blocked.challenge))).status).toBe(400);
		const extra = await options();
		expect(
			(
				await post("", {
					...(await second.register(extra.challenge)),
					approval: await a.assert(extra.approval.challenge),
				})
			).status,
		).toBe(201);
		const remove = (id: string, approval?: unknown) =>
			fetch("/admin/api/passkeys/" + id, {
				method: "DELETE",
				headers: { ...admin, "content-type": "application/json" },
				body: JSON.stringify({ approval }),
			});
		const confirm = async () => {
			const o = await (await post("/" + a.id + "/delete-options")).json<{ challenge: string }>();
			return second.assert(o.challenge);
		};
		expect((await remove(a.id)).status).toBe(403);
		expect((await remove(second.id, await confirm())).status).toBe(403);
		expect(
			(await remove(a.id, await second.assert((await options()).approval.challenge))).status,
		).toBe(403);
		expect((await remove(a.id, await confirm())).status).toBe(204);
	});

	it("verifies assertions and refuses replays, other sites, missing verification and clones", async () => {
		const a = await authenticator();
		const other = await authenticator();
		const elsewhere = await authenticator("evil.example", "https://evil.example");
		await runInDurableObject(namedStub(env, "pk-verify"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const rp = { id: "mail.test", origin: "https://mail.test" };
			await registerPasskey(store, rp, await a.register(newChallenge(store, "register")));
			const consent = "c".repeat(64);
			const fresh = () => newChallenge(store, "authorize", consent);

			const good = await a.assert(fresh());
			expect(await verifyPasskey(store, rp, good, consent)).toBe("Test key");
			await expect(verifyPasskey(store, rp, good, consent)).rejects.toThrow(/challenge/);

			const noUv = await a.assert(fresh(), 0x01);
			await expect(verifyPasskey(store, rp, noUv, consent)).rejects.toThrow(/not verified/);

			const offsite = await elsewhere.register(newChallenge(store, "register"));
			await expect(registerPasskey(store, rp, offsite)).rejects.toThrow(/origin/);

			// A registration challenge can't approve a sign-in.
			await expect(
				verifyPasskey(store, rp, await a.assert(newChallenge(store, "register")), consent),
			).rejects.toThrow(/challenge/);

			// Someone else's key, even with the right id, fails the signature.
			const forged = { ...(await other.assert(fresh())), id: a.id };
			await expect(verifyPasskey(store, rp, forged, consent)).rejects.toThrow(/signature/);

			// A counter that doesn't increase (a cloned authenticator) is refused.
			const before = store.one<{ c: number }>(
				"SELECT sign_count AS c FROM passkey WHERE id = ?",
				a.id,
			)?.c;
			store.run("UPDATE passkey SET sign_count = 1000 WHERE id = ?", a.id);
			await expect(verifyPasskey(store, rp, await a.assert(fresh()), consent)).rejects.toThrow(
				/counter/,
			);
			expect(before).toBeGreaterThan(0);
		});
	});

	it("converts DER ECDSA signatures", () => {
		const der = new Uint8Array([0x30, 0x08, 0x02, 0x02, 0x00, 0x80, 0x02, 0x02, 0x01, 0x02]);
		const raw = derToRaw(der);
		expect(raw[31]).toBe(0x80);
		expect([...raw.subarray(62)]).toEqual([1, 2]);
		expect(() => derToRaw(new Uint8Array([0x30, 0x01, 0x02]))).toThrow();
	});
});

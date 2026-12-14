// SPDX-License-Identifier: AGPL-3.0-only
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { identities } from "../webmail/src/transport";
import { testClient } from "./webmail-client";

const get = (path: string, host = "mail.test") =>
	exports.default.fetch(new Request(`https://${host}${path}`, { redirect: "manual" }));

describe("Courier webmail", () => {
	it("serves the shell and private assets only under webmail", async () => {
		const entry = await get("/webmail");
		expect(entry.status).toBe(308);
		expect(entry.headers.get("location")).toMatch(/\/webmail\/$/);
		const shell = await get("/webmail/");
		expect(shell.status).toBe(200);
		expect(shell.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(shell.headers.get("cache-control")).toContain("no-store");
		expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
		const html = await shell.text();
		expect(html).toContain("/webmail/app.js");
		expect(html).not.toContain(env.JMAP_TOKEN);
		const css = await get("/webmail/app.css");
		expect(css.headers.get("content-type")).toContain("text/css");
		expect((await get("/app.css")).status).toBe(404);
		expect((await get("/webmail/missing.js")).status).toBe(404);
		expect((await get("/webmail/", "t.household.test")).status).not.toBe(200);
		expect((await get("/jmap/session")).status).toBe(401);
	});
	it("defaults to Vellum and serves local theme artwork under the same policy", async () => {
		const html = await (await get("/webmail/")).text();
		expect(html).toContain('data-theme="vellum"');
		expect(html).toContain('data-choice="clean"');
		const css = await get("/webmail/theme.css");
		expect(css.headers.get("content-type")).toContain("text/css");
		expect(await css.text()).toContain("prefers-contrast: more");
		for (const file of ["mountains.svg", "grain.svg"]) {
			const art = await get(`/webmail/${file}`);
			expect(art.headers.get("content-type")).toContain("image/svg+xml");
			expect(art.headers.get("cross-origin-resource-policy")).toBe("same-origin");
			expect((await get(`/${file}`)).status).toBe(404);
		}
	});

	it("uses advertised JMAP capabilities and send-as identities", async () => {
		const client = await testClient();
		expect(client.has("outbound")).toBe(true);
		expect(client.has("imaginary")).toBe(false);
		expect((await identities(client)).length).toBeGreaterThan(0);
		await expect(client.call("Mailbox/missing")).rejects.toMatchObject({ type: "unknownMethod" });
	});
});

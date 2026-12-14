// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { adminRoutes } from "../src/admin/routes";
import { serverQR } from "../src/admin/server-qr";
import type { Bindings } from "../src/mcp/oauth";

describe("server QR code", () => {
	it("serves only the configured public origin", async () => {
		const origin = "https://mail.example.org";
		const bindings = { ...env, PUBLIC_ORIGIN: origin } as Bindings;
		const path = "/admin/server-qr.svg";
		const response = await adminRoutes.request(`${origin}${path}?ignored=1`, {}, bindings);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
		expect(await response.text()).toBe(serverQR(origin));
		const other = await adminRoutes.request(`https://other.example.org${path}`, {}, bindings);
		expect(other.status).toBe(404);
	});

	it("matches independent version 10-L, byte mode, mask 0 symbols", async () => {
		// SHA-256 of the reference modules in row order, 1 for black, 0 for white.
		for (const [url, digest] of [
			[
				"https://mail.example.org",
				"27af1f8edbfc2a5f4ed1a5608f21535e60123e2118cd280c57a38bf5f8a0c578",
			],
			[
				`https://${"a".repeat(248)}.test`,
				"fc8a445f2e78a63e30f5a49250e3ac8cc8b4b590f4aaa2bfe2df4b627606a968",
			],
		] as const) {
			const cells = new Array(57 * 57).fill("0");
			for (const match of (serverQR(url) ?? "").matchAll(/M(\d+) (\d+)h/g)) {
				cells[Number(match[2]) * 57 + Number(match[1])] = "1";
			}
			const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cells.join("")));
			expect(
				Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(""),
			).toBe(digest);
		}
	});

	it("doesn't include credentials, paths, or other enrollment inputs", () => {
		for (const value of [
			"http://example.org",
			"https://example.org/?id=abc",
			"https://me@example.org",
			"https://example.org/enroll",
		]) {
			expect(serverQR(value)).toBeNull();
		}
	});
});

// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { readerCards } from "../webmail/src/cards.js";
import type { Client } from "../webmail/src/client.js";
import { dismissLogin, message } from "../webmail/src/mail.js";
import type { Email } from "../webmail/src/types.js";

const code = { kind: "code", value: "012345" };
const link = { kind: "loginLink", value: "https://account.example/auth?token=abc" };
const login = { kind: "authentication", purpose: "signIn", actions: ["copyCode", "openLink"] };
const triage = {
	importance: "high",
	category: "code",
	reason: "sign-in code",
	replyAsk: null,
	keyFacts: [code, link],
};

function mockClient(response: unknown, capability = "triage") {
	const call = vi.fn(async () => response);
	const client: Client = {
		accountId: "mine",
		has: (name) => name === capability,
		call: call as Client["call"],
		upload: vi.fn(),
		download: vi.fn(),
	};
	return { client, call };
}

describe("webmail message cards", () => {
	it("allows code-only fallback exclusively when the server omits cards", () => {
		expect(readerCards({ triage })).toEqual([
			{ kind: "authentication", title: "Sign-in code", code: "012345", link: undefined },
		]);
		expect(
			readerCards({ triage: { ...triage, keyFacts: [{ ...code, confidence: "probable" }] } }),
		).toEqual([]);
		for (const cards of [
			[],
			[{ kind: "unknown" }],
			[{ ...login, purpose: "subscribe" }],
			[{ ...login, actions: ["unrecognized"] }],
		])
			expect(readerCards({ triage: { ...triage, cards } })).toEqual([]);
	});

	it("requires separate approval for each confirmed, unambiguous action", () => {
		const show = (
			actions: string[],
			keyFacts: NonNullable<Email["triage"]>["keyFacts"] = triage.keyFacts,
		) => readerCards({ triage: { ...triage, keyFacts, cards: [{ ...login, actions }] } });
		expect(show(["copyCode"])).toMatchObject([{ code: "012345", link: undefined }]);
		expect(show(["openLink"])).toMatchObject([{ code: undefined, link: new URL(link.value) }]);
		expect(show(login.actions)).toMatchObject([
			{ title: "Sign in", code: "012345", link: new URL(link.value) },
		]);
		expect(
			show(
				login.actions,
				triage.keyFacts.map((f) => ({ ...f, confidence: "probable" })),
			),
		).toEqual([]);
		expect(
			show(login.actions, [
				code,
				{ ...code, value: "654321" },
				link,
				{ ...link, value: `${link.value}x` },
			]),
		).toEqual([]);
	});

	it("restricts promoted links to HTTPS with matching purpose and no userinfo", () => {
		const reset = (value: string, linkKind = "reset") =>
			readerCards({
				triage: {
					...triage,
					keyFacts: [{ kind: "loginLink", value, linkKind }],
					cards: [{ ...login, purpose: "reset" }],
				},
			});
		for (const value of [
			"javascript:void(0)",
			"http://account.example",
			"//account.example",
			"https://account.example@unknown.example/login",
			"https://broken host",
		])
			expect(reset(value)).toEqual([]);
		expect(reset(link.value, "subscribe")).toEqual([]);
		expect(reset(link.value, "signIn")).toEqual([]);
		expect(reset(link.value)).toMatchObject([
			{ title: "Reset password", link: new URL(link.value) },
		]);
	});

	it("shows calendar status only from iMIP and never turns an invitation into a sign-in", () => {
		const invitation = { ...triage, cards: [{ kind: "calendar" }, login] };
		const show = (calendarEvent: NonNullable<Email["calendarEvent"]> | null) =>
			readerCards({ triage: invitation, calendarEvent });
		expect(show(null)).toEqual([
			{ kind: "calendar", title: "Calendar", details: ["No update recorded"] },
		]);
		expect(show({ method: "REQUEST", applied: true, detail: "created" })).toEqual([
			{ kind: "calendar", title: "Calendar invitation", details: ["Applied", "created"] },
		]);
		expect(show({ method: null, applied: false, detail: "unauthenticated" })).toEqual([
			{ kind: "calendar", title: "Calendar", details: ["Not applied", "unauthenticated"] },
		]);
	});

	it("shows only requested order details and never promotes tracking to a login", () => {
		const keyFacts = [
			code,
			link,
			{ kind: "total", value: "$12.34" },
			{ kind: "order", value: "A123" },
			{ kind: "tracking", value: "891234" },
		];
		const cards = [{ kind: "purchase", fields: ["code", "tracking", "order", "unknown"] }];
		expect(readerCards({ triage: { ...triage, cards, keyFacts } })).toEqual([
			{ kind: "purchase", title: "Purchase", details: ["Order A123", "Tracking 891234"] },
		]);
	});

	it("only requests calendar facts for a capable client", async () => {
		for (const capability of ["triage", "facts"]) {
			const { client, call } = mockClient({ list: [{ id: "m" }] }, capability);
			await message(client, "m");
			const fields = expect.arrayContaining(["calendarEvent"]);
			expect(call).toHaveBeenCalledWith(
				"Email/get",
				expect.objectContaining({
					ids: ["m"],
					properties:
						capability === "facts" ? fields : expect.not.arrayContaining(["calendarEvent"]),
				}),
			);
		}
	});

	it("corrects just the selected email without sending facts, changing splits or retrying", async () => {
		const { client, call } = mockClient({ created: { correction: { id: "saved" } } });
		await dismissLogin(client, "m");
		expect(call).toHaveBeenCalledWith("TriageCorrection/set", {
			create: { correction: { emailId: "m", scope: "email", kind: "not-a-code" } },
		});
		await expect(dismissLogin({ ...client, readOnly: true }, "m")).rejects.toThrow("unavailable");
		await expect(dismissLogin({ ...client, has: () => false }, "m")).rejects.toThrow("unavailable");
		expect(call).toHaveBeenCalledTimes(1);
		for (const response of [{}, { notCreated: { correction: { type: "forbidden" } } }]) {
			const failed = mockClient(response);
			await expect(dismissLogin(failed.client, "m")).rejects.toThrow("Refresh to check");
			expect(failed.call).toHaveBeenCalledTimes(1);
		}
	});
});

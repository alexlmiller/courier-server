// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { canFold, type Line, markerFor, sections } from "../webmail/src/sections.js";

const reply = { subject: "Re: Schedule" };
const plain = (text: string, headers = reply) =>
	sections(
		text.split(/\r\n?|\n/).map((text) => ({ text })),
		headers,
	);
const html = (text: string, attributes = "", tag = "div", type = ""): Line => ({
	text,
	marker: markerFor(tag, "", attributes, type),
});

describe("webmail reading sections", () => {
	it("finds a short signature and wrapped attribution independently, keeping original offsets", () => {
		expect(
			plain("Yes.\r\n\r\n-- \r\nAri\r\n\r\nOn Tue, Jo\r\n<jo@example.org> wrote:\r\n> Lunch?"),
		).toEqual({ signature: 2, history: 5 });
		expect(plain("Ja.\nAm 4. Juni schrieb Jo:\n> Um 2?").history).toBe(1);
		expect(plain("Oui.\nLe lundi Jean a écrit :\n> Demain ?").history).toBe(1);
		expect(plain("Yes.\n--\nAri\nari@example.org").signature).toBe(1);
		expect(plain("OK.\n-- \nRenée L.\n+1 555 0100").signature).toBe(1);
		expect(plain("Sí.\nEl martes, Leo escribió:\n> ¿Café?").history).toBe(1);
	});

	it.each(["Sent from my iPhone", "Get Outlook for iOS", "Sent from Yahoo Mail for Android"])(
		"only folds a terminal mobile footer, %s",
		(footer) => {
			expect(plain(["Yes", footer].join("\n")).signature).toBe(1);
			expect(plain([footer, "On Tue Jo wrote:", "> Old"].join("\n"))).toEqual({});
			expect(plain(["Hi", footer, "Actually, wait."].join("\n")).signature).toBeUndefined();
		},
	);

	it("keeps forwards, inline answers, whole-message quotes and ambiguous signatures visible", () => {
		for (const text of [
			"FYI\n----- Forwarded message -----\nOn Tue Jo wrote:\n> See attached",
			"FYI\nBegin forwarded message:\n> See attached",
			"FYI\nFrom: Jo\nSent: Today\nSubject: FW: Contract\nPlease review",
			"On Tue Jo wrote:\n> Lunch?",
			"> When?\nTomorrow.\n> Where?\nIn town.",
			"Hi\n-- \nAri\nPS Please wait.",
			"Hi\n-- \nAri\nPlease call me tomorrow.",
			"Budget\n-- \nPlease bring the invoice",
			"FYI\n--- Mensaje reenviado ---\n> Earlier",
			"Thanks,\nAri",
			"Size\n>= 5",
			"Size\n> 5 minutes",
			"Part one\n--\nPart two",
			"Please reply\n--\nEmail the order to ari@example.org",
			"Yes.\n-- \nAri\n\nOne more thing.",
			"Sale\nUnsubscribe\n-- \nStore",
		])
			expect(plain(text)).toEqual({});
		expect(plain("> When?\nTomorrow.\n> Where?\nIn town.\n> Thanks").history).toBe(4);
		expect(
			plain("Here's the schedule.\n> 5 minutes", { subject: "Schedule" }).history,
		).toBeUndefined();
	});

	it("requires reply evidence and a complete Outlook header with something below it", () => {
		const text = "OK.\n-----Original Message-----\nFrom: Jo\nSent: Today\nSubject: Plan\nLunch?";
		expect(plain(text).history).toBe(1);
		expect(plain(text, { subject: "Schedule" }).history).toBeUndefined();
		expect(plain("OK.\nFrom: Jo\nDate: Today\nSubject: Schedule").history).toBeUndefined();
		expect(
			plain("See my answers\nFrom: Jo\nSent: Tue\nSubject: Plan\n> When?\nToday.\n> Where?\nHere.")
				.history,
		).toBeUndefined();
		expect(
			sections(
				[
					html("OK."),
					html("", "", "hr"),
					{ text: "From: Jo", marker: markerFor("div", "divRplyFwdMsg", "", "") },
					html("Subject: Schedule"),
					html("Lunch?"),
				],
				reply,
			).history,
		).toBe(1);
	});

	it("recognizes client markers without treating ordinary blockquotes as history", () => {
		expect(
			sections(
				[
					html("Yes."),
					html("Ari", "gmail_signature"),
					html("Jo:", "gmail_attr"),
					html("Lunch?", "gmail_quote", "blockquote"),
				],
				reply,
			),
		).toEqual({ signature: 1, history: 2 });
		expect(
			sections(
				[
					html("Yes."),
					html("Ari", "moz-signature"),
					html("Jo:", "moz-cite-prefix"),
					html("Lunch?", "", "blockquote", "cite"),
				],
				reply,
			),
		).toEqual({ signature: 1, history: 2 });
		expect(markerFor("div", "AppleMailSignature", "", "")).toBe("signature");
		expect(markerFor("div", "ms-outlook-mobile-signature", "", "")).toBe("signature");
		expect(markerFor("div", "yahoo_quoted_123", "", "")).toBe("quote");
		expect(sections([html("Book club"), html("A quote", "", "blockquote")], reply)).toEqual({});
		expect(
			sections(
				[html("Lunch?", "gmail_quote"), html("Yes."), html("Where?", "gmail_quote"), html("Here.")],
				reply,
			),
		).toEqual({});
	});

	it("keeps promotions, receipts, drafts and forwarded subjects intact", () => {
		const email = { subject: "Schedule", keywords: {} };
		expect(canFold(email)).toBe(true);
		expect(canFold({ ...email, subject: "Fwd: Schedule" })).toBe(false);
		expect(canFold({ ...email, keywords: { $draft: true } })).toBe(false);
		for (const category of ["newsletter", "marketing", "transactional", "commerce", "code"])
			expect(canFold({ ...email, triage: { category } })).toBe(false);
	});
});

import { describe, expect, it } from "vitest";
import { ownPreview } from "../src/jmap/mail";
import type { ParsedEmail } from "../src/mailcore";
import { cutQuotedHistory } from "../src/mcp/tools";
import { ownWords, splitQuoted } from "../src/util/quote";

describe("quoted history", () => {
	it("cuts a reply quote under On … wrote:, and the halves add up", () => {
		const body =
			"Sounds good, see you then.\n\nDana\n\nOn Tue, Dec 9, 2026 at 3:00 PM Sam Lee <sam@example.com> wrote:\n> Lunch Friday?\n>\n> Sam\n";
		const split = splitQuoted(body);
		expect(split?.own).toBe("Sounds good, see you then.\n\nDana");
		expect((split?.own ?? "") + (split?.quote ?? "")).toBe(body);
	});

	it("reads wrapped, translated and CRLF attributions", () => {
		expect(
			ownWords(
				"Yes.\n\nOn Tue, Dec 9, 2026 at 3:00 PM Sam Lee <\nsam@example.com> wrote:\n> Lunch?",
			),
		).toBe("Yes.");
		expect(
			ownWords(
				"Ja.\n\nAm Di., 9. Dez. 2026 um 15:00 Uhr schrieb Sam <sam@example.com>:\n> Mittag?",
			),
		).toBe("Ja.");
		expect(ownWords("Yes.\r\n\r\nOn Tue Sam wrote:\r\n> Lunch?\r\n")).toBe("Yes.\r");
	});

	it("cuts Outlook headers with the rule above them", () => {
		const outlook =
			"Approved.\n\n________________________________\nFrom: Sam Lee <sam@example.com>\nSent: Tuesday, December 9, 2026 3:00 PM\nTo: Dana\nSubject: RE: Budget\n\nCan you approve?";
		expect(ownWords(outlook)).toBe("Approved.");
		expect(
			ownWords(
				"Done.\n\n-----Original Message-----\nFrom: Sam\nSent: Tuesday\nSubject: Task\n\nPlease do it",
			),
		).toBe("Done.");
	});

	it("keeps forwards whole, but cuts a forward quoted in a reply", () => {
		const gmail =
			"FYI, see below.\n\n---------- Forwarded message ---------\nFrom: Sam <sam@example.com>\nSubject: Contract\n\nHere it is.\n\nOn Mon wrote:\n> old";
		expect(splitQuoted(gmail)).toBeNull();
		expect(
			splitQuoted("See below\n\nBegin forwarded message:\n\nFrom: Sam\nSubject: Hi\n\nHello"),
		).toBeNull();
		expect(
			splitQuoted(
				"FYI\n\nFrom: Sam <sam@example.com>\nSent: Tuesday\nTo: Dana\nSubject: FW: Contract\n\nHere it is.",
			),
		).toBeNull();
		expect(
			ownWords(
				"Thanks, I'll read it.\n\nOn Tue Dana <d@example.com> wrote:\n> FYI\n> ---------- Forwarded message ---------\n> Here it is.",
			),
		).toBe("Thanks, I'll read it.");
	});

	it("keeps inline answers and bodies with nothing of their own", () => {
		const inline =
			"On Tue Sam wrote:\n> Lunch Friday?\nYes.\n> Where?\nThe usual.\n\n> Sam\n> (sent from phone)";
		expect(ownWords(inline)).toBe("On Tue Sam wrote:\n> Lunch Friday?\nYes.\n> Where?\nThe usual.");
		expect(splitQuoted("On Tue Sam wrote:\n> Lunch Friday?\nYes.")).toBeNull();
		expect(splitQuoted("On Tue Sam wrote:\n> Lunch Friday?")).toBeNull();
		expect(splitQuoted("Hi\n\nOn reflection, here is what I wrote:")).toBeNull();
		expect(splitQuoted("Plain message with no quote.")).toBeNull();
	});

	it("cuts only text/plain body values, and marks them", () => {
		const email = {
			textBody: [
				{ partId: "1", type: "text/plain" },
				{ partId: "2", type: "text/html" },
			],
			bodyValues: {
				"1": { value: "Yes.\n\nOn Tue Sam wrote:\n> Lunch?", isTruncated: false },
				"2": {
					value: "<div>Yes.</div><blockquote>On Tue Sam wrote:</blockquote>",
					isTruncated: false,
				},
			},
		};
		cutQuotedHistory(email);
		expect(email.bodyValues["1"]).toEqual({
			value: "Yes.",
			isTruncated: false,
			quotedHistoryRemoved: true,
		});
		expect(email.bodyValues["2"].value).toContain("blockquote");
	});

	it("makes the preview from the message's own words", () => {
		const parsed = (searchText: string, preview: string) =>
			({ searchText, preview }) as unknown as ParsedEmail;
		const reply = parsed(
			"Works for me.\n\nDana\n\nOn Thu Alex wrote:\n> Does Wednesday work?",
			"Works for me. Dana On Thu Alex wrote: > Does",
		);
		expect(ownPreview(reply)).toBe("Works for me. Dana");
		expect(ownPreview(parsed("Plain note", "Plain note"))).toBe("Plain note");
		expect(
			[...ownPreview(parsed(`${"é".repeat(400)}\n\nOn Thu Alex wrote:\n> Hi`, "x"))].length,
		).toBe(256);
	});
});

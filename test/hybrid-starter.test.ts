// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { deliverySignals } from "../src/account/hybrid-signals";
import { STARTER_CUTOFF, starterScore } from "../src/account/hybrid-starter";
import { parseEmail } from "../src/mailcore";

const warning = { urgent: 1, security: 1, replyDiff: 1, html: 1 };

it("casts the same bounded numeric vote for any mailbox", () => {
	const score = starterScore(warning);
	expect(score).toBeCloseTo(1 / (1 + Math.exp(-2.043223)), 6);
	expect(score).toBeGreaterThan(STARTER_CUTOFF);
	expect(
		starterScore({
			...warning,
			dmarc: 1,
			dkim: 1,
			authenticated: 1,
			tier: 2,
			star: 1,
			junk: 1,
			htmlSize: 5000,
			textSize: 5000,
			domainLength: 42,
		}),
	).toBe(score);
	expect(starterScore({})).toBeLessThan(STARTER_CUTOFF);
	expect(
		starterScore({ bulk: 1, promo: 1, click: 1, automated: 1, list: 1, html: 1 }),
	).toBeLessThan(STARTER_CUTOFF);
	for (const urgent of [-1, 2, Number.NaN, Number.POSITIVE_INFINITY]) {
		expect(starterScore({ ...warning, urgent })).toBe(0);
	}
});

it("uses stored message structure and the short preview without fetching markup", () => {
	const raw = [
		"From: Example <sender@news.example>",
		"Reply-To: other@different.test",
		"Subject: Urgent security alert",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<p>Account verification required.</p>",
	].join("\r\n");
	const parsed = parseEmail(new TextEncoder().encode(raw));
	const signals = deliverySignals({
		...parsed,
		searchText: "",
		preview: parsed.preview.slice(0, 170),
	});
	expect(signals).toMatchObject({
		html: 1,
		htmlSize: 0,
		textSize: 0,
		urgent: 1,
		security: 1,
		replyDiff: 1,
	});
	expect(starterScore(signals)).toBeGreaterThan(STARTER_CUTOFF);
});

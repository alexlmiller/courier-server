// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { deliverySignals, signalKeys } from "../src/account/hybrid-signals";
import { parseEmail } from "../src/mailcore";
// @ts-expect-error The standalone offline evaluator has no TypeScript declarations.
import { deliverySignals as offline } from "../tools/inbox-study/delivery.mjs";

const pass =
	"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=sender.test";
const gmail = [
	"Received: from mx.sender.test by mx.google.com with ESMTPS",
	"Authentication-Results: mx.google.com; dmarc=pass header.from=sender.test",
];
const origin = { ownerImport: true, noReceipt: true };
const html =
	'<!doctype html><a href="https://go.sender.test/shop">Hello</a><img src="https://images.example.test/logo"><a href="https://different.test/utm_source">Click</a>';

function mail(headers: string[] = [], body = "Dear test recipient, here is your invoice.") {
	return parseEmail(
		new TextEncoder().encode(
			[
				...headers,
				"From: Synthetic Support 123 <no-reply@sender.test>",
				"To: Test <alice@sender.test>",
				"Subject: Re: Important Payment $25",
				"Message-ID: <M123.4-Ab@sender.test>",
				"",
				body,
			].join("\r\n"),
		),
	);
}

describe("hybrid delivery features", () => {
	it("matches every offline feature in persistence order", () => {
		const rich = mail(
			[
				pass,
				"Content-Type: text/html; charset=utf-8",
				"Reply-To: test@different.test",
				"Cc: test@elsewhere.test",
				"List-Unsubscribe: <mailto:leave@sender.test>",
				"List-Id: News <news.sender.test>",
				"DKIM-Signature: v=1; d=sender.test; b=example",
				"References: <earlier@sender.test>",
			],
			html,
		);
		const rank = (d: string) => (d === "sender.test" ? 2 : d === "example.test" ? 1 : 0);
		for (const parsed of [
			mail(),
			rich,
			mail(gmail),
			mail(["Authentication-Results: mx.cloudflare.net; dmarc=fail header.p=reject"]),
		]) {
			for (const source of [{}, origin]) {
				const markup = parsed === rich ? html : "";
				const signals = deliverySignals(parsed, markup, rank, source);
				const original = offline(parsed, markup, rank, source);
				expect(Object.keys(original)).toEqual(signalKeys);
				expect(Object.entries(signals)).toEqual(Object.entries(original));
				expect(Object.values(signals).every(Number.isFinite)).toBe(true);
			}
		}
		expect(deliverySignals(rich, html, rank)).toMatchObject({
			authenticated: 1,
			chain: 1,
			role: 1,
			bulk: 1,
			replyDiff: 1,
			ownLink: 1,
			linkDomains: 2,
			domains: 3,
			firstTier: 2,
			imageTier: 1,
			unranked: 1,
		});
	});
	it("uses only the receiver matching the supplied origin and one aligned From", () => {
		expect(deliverySignals(mail([pass])).authenticated).toBe(1);
		expect(deliverySignals(mail([pass]), "", undefined, { noReceipt: true }).authenticated).toBe(0);
		expect(deliverySignals(mail([pass, "From: other@sender.test"])).authenticated).toBe(0);
		expect(deliverySignals(mail([pass.replace("sender.test", "other.test")])).authenticated).toBe(
			0,
		);
		const imported = (headers: string[]) =>
			deliverySignals(mail(headers), "", undefined, origin).authenticated;
		expect(deliverySignals(mail(gmail)).authenticated).toBe(0);
		expect(imported(gmail)).toBe(1);
		expect(imported(gmail.slice(1))).toBe(0);
		expect(imported(["Authentication-Results: elsewhere.test; dmarc=pass", ...gmail])).toBe(0);
	});
	it("excludes user outcomes and provider verdicts", () => {
		const labeled = {
			...mail([pass, "X-Spam-Status: yes", "X-Gm-Spam: 1", "X-Gmail-Labels: Spam"]),
			junk: true,
			star: true,
			trash: true,
			labels: ["SPAM"],
		};
		expect(deliverySignals(labeled)).toEqual(deliverySignals(mail([pass])));
	});
	it("limits extraction and ignores credentials in link authorities", () => {
		const m = {
			...mail(),
			subject: "a".repeat(510),
			preview: "b".repeat(190),
			searchText: "c".repeat(70000),
		};
		const markup = `<a href="https://sender.test@other.test/link">url</a>${" ".repeat(65000)}${html}`;
		expect(deliverySignals(m, markup, () => Number.NaN)).toMatchObject({
			subSize: 500,
			previewSize: 170,
			textSize: 64000,
			htmlSize: 64000,
			urls: 0,
			ownLink: 0,
			tier: 0,
		});
	});
});

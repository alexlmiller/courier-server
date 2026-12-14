// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { acceptedAuthResults, authenticatedFrom, trustedAuthResults } from "../src/account/spam";
import { parseEmail } from "../src/mailcore";
import { classify, type RuleInput } from "../src/triage/rules";

const enc = new TextEncoder();

function buildMsg(headers: string[], body = "Hello"): ReturnType<typeof parseEmail> {
	return parseEmail(
		enc.encode([...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n")),
	);
}

function baseInput(
	overrides: Partial<RuleInput> & { parsed: ReturnType<typeof parseEmail> },
): RuleInput {
	return {
		authFrom: overrides.parsed.from?.[0]?.email?.toLowerCase() ?? null,
		contact: false,
		threadParticipant: false,
		override: null,
		alertSender: false,
		loginLink: false,
		rcptTo: ["alex@household.test"],
		own: ["alex@household.test", "alex@second.test", "team@second.test"],
		primaryDomain: "household.test",
		machineDomains: [],
		pitchAddresses: ["team@second.test", "alex@second.test"],
		devSenders: [],
		...overrides,
	};
}

describe("Triage v6: imported DMARC, precision pitches, portfolio updates, and actionability", () => {
	it("accepts mx.google.com DMARC pass only for owner imports with Gmail MX hop", () => {
		const parsed = buildMsg([
			"Received: from mail.advisor.example by mx.google.com with ESMTPS id h1;\r\n        Mon, 07 Dec 2026 10:00:00 -0800",
			"Authentication-Results: mx.google.com; dkim=pass header.i=@advisor.example; dmarc=pass (p=REJECT) header.from=advisor.example",
			"From: advisor@advisor.example",
			"To: alex@household.test",
			"Subject: RE: Annual documents",
		]);
		expect(trustedAuthResults(parsed)).toBeNull();
		expect("error" in authenticatedFrom(parsed)).toBe(true);

		const importedAuth = acceptedAuthResults(parsed, { ownerImport: true, noReceipt: true });
		expect(importedAuth?.dmarc).toBe("pass");
		expect(importedAuth?.headerFrom).toBe("advisor.example");
		expect(importedAuth?.authserv).toBe("mx.google.com (import)");
		expect(authenticatedFrom(parsed, { ownerImport: true, noReceipt: true })).toEqual({
			address: "advisor@advisor.example",
		});
	});

	it("routes cold Google Group pitches on <team.second.test> to pitch, even when BCC'd", () => {
		const parsed = buildMsg([
			"From: founder@company.example",
			"Subject: Example Labs Document",
			"List-Id: <team.second.test>",
			"List-Unsubscribe: <mailto:team+unsubscribe@second.test>",
			"Precedence: list",
		]);
		const v = classify(baseInput({ parsed, rcptTo: [] }));
		expect(v.category).toBe("pitch");
		expect(v.importance).toBe("normal");
	});

	it("never routes known contacts, thread participants, or calendar invites to pitch", () => {
		const knownDeck = buildMsg([
			"From: casey@sample.example",
			"To: alex@second.test",
			"Subject: Updated product deck — would love your feedback",
		]);
		const v1 = classify(
			baseInput({ parsed: knownDeck, contact: true, rcptTo: ["alex@second.test"] }),
		);
		expect(v1.category).toBe("person");
		expect(v1.importance).toBe("high");

		const threadJoin = buildMsg([
			"From: jordan@studio.example",
			"To: alex@second.test",
			"Subject: Re: Planning the weekly podcast recording",
		]);
		const v2 = classify(
			baseInput({ parsed: threadJoin, threadParticipant: true, rcptTo: ["alex@second.test"] }),
		);
		expect(v2.category).toBe("person");

		const invite = buildMsg([
			"From: host@studio.example",
			"To: alex@second.test",
			"Subject: Invitation: Weekly podcast recording",
		]);
		const v3 = classify(baseInput({ parsed: invite, rcptTo: ["alex@second.test"] }));
		expect(v3.category).toBe("person");
	});

	it("routes <portfolio.second.test> updates to transactional and moderation reports to other/low", () => {
		const portfolio = buildMsg([
			"From: portfolio@second.test",
			"To: portfolio@second.test",
			"Subject: Example Widgets Inc. has sent you a message on Carta",
			"List-Id: <portfolio.second.test>",
			"List-Unsubscribe: <mailto:portfolio+unsubscribe@second.test>",
		]);
		const vp = classify(baseInput({ parsed: portfolio, rcptTo: ["portfolio@second.test"] }));
		expect(vp.category).toBe("transactional");
		expect(vp.importance).toBe("normal");
		expect(vp.reason).toBe("portfolio update");

		const modReport = buildMsg([
			"From: team@second.test",
			"To: team+managers@second.test",
			"Subject: Moderator's spam report for team@second.test",
			"List-Id: <team.second.test>",
		]);
		const vm = classify(baseInput({ parsed: modReport, rcptTo: ["team+managers@second.test"] }));
		expect(vm.category).toBe("other");
		expect(vm.importance).toBe("low");
	});

	it("upgrades authenticated ACTION REQUIRED financial mail to high while keeping Coolify patches dev/normal", () => {
		const angellist = buildMsg([
			"From: invest@angellist.com",
			"To: alex@household.test",
			"Subject: Re: ACTION REQUIRED: Information needed to complete your AngelList investment",
		]);
		const va = classify(baseInput({ parsed: angellist }));
		expect(va.importance).toBe("high");
		expect(va.category).toBe("transactional");

		const coolify = buildMsg([
			"From: cloud@household.test",
			"To: alex@household.test",
			"Subject: Coolify: [ACTION REQUIRED] 24 server patches available on demo-vm1",
		]);
		const vc = classify(baseInput({ parsed: coolify }));
		expect(vc.category).toBe("dev");
		expect(vc.importance).toBe("normal");
	});

	it("classifies Apple subscription renewals and Lyft rides as transactional", () => {
		const apple = buildMsg([
			"From: no_reply@email.apple.com",
			"To: alex@household.test",
			"Subject: Your Subscription Is Renewing",
		]);
		expect(classify(baseInput({ parsed: apple })).category).toBe("transactional");

		const lyft = buildMsg([
			"From: no-reply@lyftmail.com",
			"To: alex@household.test",
			"Subject: Your ride with Jordan on April 3",
		]);
		expect(classify(baseInput({ parsed: lyft })).category).toBe("transactional");
	});
});

// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { parseEmail } from "../src/mailcore";
import { loginAnchors } from "../src/push/links";
import { detectLogin, loginTemplate } from "../src/triage/login";
import { keyFacts } from "../src/triage/rules";

function message(subject: string, body: string, from = "auth@service.example") {
	const raw = new TextEncoder().encode(
		[
			`From: <${from}>`,
			`Subject: ${subject}`,
			`Content-Type: ${body.includes("<") ? "text/html" : "text/plain"}; charset=utf-8`,
			"",
			body,
		].join("\r\n"),
	);
	return { raw, parsed: parseEmail(raw) };
}

// Ensure both new mail and re-triage get the same verdict, including privacy.
function check(subject: string, body: string, authFrom = "auth@service.example") {
	const { raw, parsed } = message(subject, body, authFrom);
	const withRaw = detectLogin(parsed, { raw, authFrom, senderPrior: -3 });
	const anchors = structuredClone(loginAnchors(raw, parsed));
	expect(detectLogin(parsed, { anchors, authFrom, senderPrior: 3 })).toEqual(withRaw);
	return withRaw;
}

describe("Message purpose and exact credential", () => {
	it("does not turn a returned message into a sign-in prompt", () => {
		expect(
			check("Delivery Status Notification (Failure)", "Your login code is 483702."),
		).toMatchObject({ tier: "none", code: null, links: [], sensitive: true });
		const { parsed } = message("Your login code", "Your login code is 483702.");
		if (!parsed.parts[0]) throw new Error("expected a root part");
		parsed.parts[0].type = "multipart/report";
		expect(detectLogin(parsed, { authFrom: "auth@service.example" })).toMatchObject({
			tier: "none",
			code: null,
			links: [],
			sensitive: true,
		});
	});

	it("distinguishes billing and account verification from the same sender", () => {
		const sender = "notify@starlink.example";
		for (const id of ["INV-483702", "INV-96301234-483702", "483702"]) {
			const invoice = check(
				"Your Starlink invoice",
				`<p>Your payment is due soon.</p><a href="https://starlink.example/login?token=abc">Sign in</a><footer>Invoice ID: ${id}</footer>`,
				sender,
			);
			expect(invoice).toMatchObject({ code: null, links: [], tier: "none" });
		}
		expect(
			check("Your Starlink verification code", "Your verification code is 483702.", sender),
		).toMatchObject({ tier: "sure", code: { code: "483702" }, sensitive: true });
	});

	it("distinguishes envelope access from account verification from the same sender", () => {
		const sender = "mail@docusign.example";
		const signing = check(
			"Confirm your agreement",
			'<a href="https://docusign.example/Signing/EmailStart.aspx?token=abc">Review agreement</a><p>Alternate signing method: enter the security code 482913.</p>',
			sender,
		);
		expect(signing).toMatchObject({ tier: "none", code: null, links: [], sensitive: true });
		const device = check(
			"Verify your device",
			"Your DocuSign verification code is 482913.",
			sender,
		);
		expect(device).toMatchObject({ tier: "sure", code: { code: "482913", purpose: "verify" } });
	});

	it.each([
		["Account update", "Sign in to manage your account.\n483702"],
		["Account update", "Invoice ID: INV-483702"],
		["Your code is 483702", "Have a great day!"],
		["Reservation confirmed", "Your confirmation code is 483702."],
		["Account access", "Your access code is 483702."],
		["Your login code", "Account number:\n483702"],
		["Your verification code", "Your verification code is INV-582304-483702."],
		["Your verification code", "Your verification code is 123456789."],
		["Your verification code", "Your verification code is 123456 or 483702."],
		["Your verification code", "Your verification code is 123456. Your sign-in code is 483702."],
		["Your sign-in code is 483702", "Your verification code is 123456."],
		["Your verification code", "Verification code: XXXXX696"],
		["Fw: Your login code is 483702", "Your login code is 483702."],
		["Re: Can you help?", "All set.\n> Your login code is 483702."],
		["Reminder", "Your password was changed.\n-- \nYour login code is 483702."],
		[
			"Your account",
			"<p>Your balance is ready.</p><div style='display:none'>Your sign-in code is 483702.</div>",
		],
		["Your account", "<p>Thanks!</p><blockquote>Your sign-in code is 483702.</blockquote>"],
	])("abstains on %s / %s", (subject, body) => {
		expect(check(subject, body)).toMatchObject({ tier: "none", code: null, links: [] });
	});

	it.each([
		["Your security code", "048372", "048372", "signIn"],
		["Your Example passcode", "483702\nExpires in 15 minutes.", "483702", "signIn"],
		["Your Example passcode is 483702", "Never share this number.", "483702", "signIn"],
		["Your one-time password", "Use 483702 to finish signing in.", "483702", "signIn"],
		["Password reset code", "Enter the following code: 910432.", "910432", "reset"],
		["Account access", "Here is your password reset code: 910432.", "910432", "reset"],
		["012 345 is your sign-in code", "Use this code to log in.", "012345", "signIn"],
		["Verify your email", "Enter this verification code: ABC-123", "ABC-123", "verify"],
		[
			"Confirm your email address",
			"Here's the verification code for your new library account:\n\n072514",
			"072514",
			"verify",
		],
		[
			"Sign in to Example",
			"<p>Your verification code:</p><div>483<b>702</b></div><footer>123456</footer>",
			"483702",
			"signIn",
		],
		[
			"Sign-in code",
			"Your verification code is 483702.\nSign in: https://service.example/login",
			"483702",
			"signIn",
		],
	])("extracts one exact value for %s", (subject, body, code, purpose) => {
		expect(check(subject, body)).toMatchObject({
			tier: "sure",
			code: { code, purpose },
			links: [],
			sensitive: true,
		});
	});

	it("does not promote a code truncated at the text limit", () => {
		const tail = "Your verification code is 4829";
		const body = `${"x".repeat(8192 - tail.length - 1)}\n${tail}13725`;
		expect(check("Verification", body)).toMatchObject({ tier: "none", sensitive: true });
	});
});

describe("Login link eligibility", () => {
	it.each([
		["Sign in to Service", '<a href="https://service.example/login">Sign in</a>'],
		[
			"Verify your account",
			'<a href="https://service.example/login?utm_campaign=test">Sign in</a>',
		],
		["Your account", '<a href="https://service.example/login?token=abc">Check activity</a>'],
		["Confirm your order", '<a href="https://service.example/confirm?token=abc">Confirm</a>'],
		["Sign in to Service", '<a href="https://service.example/checkout?token=abc">Pay now</a>'],
		["Sign in to Service", '<a href="https://service.example.invalid/login?token=abc">Sign in</a>'],
		["Sign in to Service", '<a href="https://service.auth0.com/login?token=abc">Sign in</a>'],
		["Sign in to Service", '<a href="http://service.example/login?token=abc">Sign in</a>'],
		[
			"Sign in to Service",
			'<a href="https://service.example/login?token=abc">Sign in</a><a href="https://service.example/login?token=def">Sign in</a>',
		],
		[
			"Sign in to Service",
			'<footer><a href="https://service.example/login?token=abc">Sign in</a></footer>',
		],
		["Sign in to Service", '<a href="https://service.example/login?token=abc">Sign in'],
		["Sign in to Service", "Click here: https://service.example/login"],
		[
			"Reminder",
			"Thanks.\nOn Tue, Alex wrote:\nUse this link to sign in: https://service.example/login?token=abc",
		],
	])("excludes navigation, ambiguous or untrusted targets in %s / %s", (subject, body) => {
		expect(check(subject, body)).toMatchObject({ tier: "none", links: [] });
	});

	it.each([
		["Sign in to Service", "Sign in", "login", "signIn"],
		["Your link", "Sign in to Service", "auth/callback", "signIn"],
		["Confirm your account", "Verify", "verify", "verify"],
		["Password reset", "Reset your password", "reset-password", "reset"],
	])("keeps the exact authenticated action in %s", (subject, text, path, kind) => {
		const url = `https://app.service.example/${path}?token=abc`;
		const button = `<a href="${url}">${text}</a>`;
		const result = check(
			subject,
			`${button}<a href="https://service.example/login">Sign in</a>${button}`,
		);
		expect(result).toMatchObject({ tier: "sure", links: [{ url, kind }], sensitive: true });
	});
});

describe("Sensitivity and dismissals", () => {
	it("keeps possible credentials private without turning them into actions", () => {
		const { parsed, raw } = message("Your login code", "Your login code is 483702.");
		for (const opts of [
			{ authFrom: null },
			{ authFrom: "auth@service.example", suppressed: true },
		]) {
			const login = detectLogin(parsed, { ...opts, raw });
			expect(login.sensitive).toBe(true);
			expect(keyFacts(parsed, opts.authFrom, login)).toEqual([]);
		}
		expect(check("Your login code", "Your login code is 123456 or 654321.").sensitive).toBe(true);
		expect(check("Sale", "Our favorite gifts are back in stock.").sensitive).toBe(false);
	});

	it("masks variable fields and never relies on full text to compare templates", () => {
		const a = message(
			"Your verification code is 483702",
			"Enter 483702. https://service.example/login?token=abc",
		).parsed;
		const b = message(
			"Your verification code is 093104",
			"Enter 093104. https://service.example/login?token=def",
		).parsed;
		const c = message("Your password reset code", "Enter 093104.").parsed;
		expect(loginTemplate(a)).toEqual(loginTemplate({ ...b, searchText: "" }));
		expect(loginTemplate(a)).not.toEqual(loginTemplate(c));
		expect(loginTemplate(a)).not.toContain("483702");
	});
});

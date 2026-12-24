// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { parseEmail } from "../src/mailcore";
import { anchors, hasHtmlBody, loginAnchors, visibleLoginText } from "../src/push/links";

function evidence(body: string, type = "text/html") {
	const raw = new TextEncoder().encode(
		["From: login@example.test", "Subject: Account", `Content-Type: ${type}`, "", body].join(
			"\r\n",
		),
	);
	const parsed = parseEmail(raw);
	const links = structuredClone(loginAnchors(raw, parsed));
	return { parsed, links, text: visibleLoginText(parsed, links) };
}

const link = '<a href="https://example.test/login?token=abc">Sign in</a>';

describe("Visible login evidence", () => {
	it("keeps the visible code and block boundaries deep in HTML without any anchors", () => {
		const intro = "Account information. ".repeat(300);
		const { text, links } = evidence(
			`<html><head><title>Code 111111</title></head><body><p>${intro}</p><table><tr><td>Your&nbsp;verification code:</td><td><b>482</b><span>9&#49;3</span></td></tr></table></body></html>`,
		);
		expect(text).toBe(`${intro.trim()}\nYour verification code:\n482913`);
		expect(links).toEqual([{ href: "", text: "", visibleText: text }]);
	});

	it("limits each action's context to its own neighboring blocks", () => {
		const { links } = evidence(
			`<section>Verify another account.</section><p>Use this link to sign in.</p><a title='href="https://other.test" >' href="https://example.test/continue"><b>Con</b>tinue</a><p>Expires in 10 minutes.</p><a href="https://example.test/news">Latest news</a><hr>Reset your password`,
		);
		expect(links[0]).toMatchObject({
			href: "https://example.test/continue",
			text: "Continue",
			context: "Use this link to sign in. Expires in 10 minutes.",
		});
		expect(links[1]?.context).toBe("Expires in 10 minutes.");
	});

	it.each([
		"footer",
		"nav",
		"blockquote",
		"div class='email-footer'",
		"div role='contentinfo'",
		"span class='preheader'",
		"div class='gmail_quote'",
		"div id='x_yahoo_quoted_12'",
		"div hidden",
		"span aria-hidden='true'",
		"p style='DISPLAY: none !important'",
		"div style='visibility:hidden'",
		"table style='mso-hide: all'",
		"div style='max-height: 0px'",
		"div style='opacity: 0'",
		"template",
	])("omits text and URLs under %s while flagging the privacy risk", (element) => {
		const hidden = `<${element}><p>Your verification code is 111111.</p>${link}</${element.split(" ")[0]}>`;
		const { links, text } = evidence(`<p>Invoice available</p>${hidden}<p>Payment due</p>`);
		expect(text).toBe("Invoice available\nPayment due");
		expect(links).toEqual([{ href: "", text: "", visibleText: text, suppressed: true }]);
	});

	it("keeps the main action apart from hidden anchors and reply history", () => {
		const { links, text } = evidence(
			`<div class="preheader">${link}</div><p>Welcome back.</p><a href="https://example.test/now">Log in</a><div id="divRplyFwdMsg">From: Joe</div>${link}`,
		);
		expect(text).toBe("Welcome back.\nLog in");
		expect(links).toEqual([
			{
				href: "https://example.test/now",
				text: "Log in",
				context: "Welcome back.",
				visibleText: text,
				suppressed: true,
			},
		]);
	});

	it("drops quoted links even when only a plain attribution marks the history", () => {
		const { links, text } = evidence(`Thanks.<br>On Tue, Alice wrote:<br>${link}`);
		expect(text).toBe("Thanks.");
		expect(links[0]?.href).toBe("");
		expect(links[0]?.suppressed).toBe(true);
	});

	it("drops unstructured footer anchors as well as their labels", () => {
		const { links, text } = evidence(`<p>Thanks.</p><p>Manage your preferences</p>${link}`);
		expect(text).toBe("Thanks.");
		expect(links[0]?.href).toBe("");
		expect(links[0]?.suppressed).toBe(true);
	});

	it("keeps comments, script and style content out of visible text even with apparent closing tags", () => {
		const { links, text } = evidence(
			`<body><script>const html = '</body>${link}'</script><!-- ${link} --><style>p::after { content: '${link}' }</style><p>Thanks.</p></body>`,
		);
		expect(text).toBe("Thanks.");
		expect(links[0]?.href).toBe("");
		expect(links[0]?.suppressed).toBe(true);
	});

	it("uses the real MIME type when mailcore lists a plain part as HTML too", () => {
		const { parsed, text, links } = evidence("Your verification code is 482913.", "text/plain");
		expect(hasHtmlBody(parsed)).toBe(false);
		expect(links).toEqual([]);
		expect(text).toBe("Your verification code is 482913.");
	});

	it("never promotes the other MIME alternative, a flattened preview, or legacy HTML links", () => {
		const { parsed, text, links } = evidence(
			[
				"--B",
				"Content-Type: text/plain",
				"",
				"Your verification code is 111111.",
				"--B",
				"Content-Type: text/html",
				"",
				"<p>Invoice paid</p><footer>482913</footer>",
				"--B--",
			].join("\r\n"),
			'multipart/alternative; boundary="B"',
		);
		expect(hasHtmlBody(parsed)).toBe(true);
		expect(text).toBe("Invoice paid");
		expect(visibleLoginText(parsed, [])).toBe("");
		expect(visibleLoginText(parsed, [{ href: "https://example.test", text: "Sign in" }])).toBe("");
		expect(links[0]?.visibleText).toBe("Invoice paid");
	});

	it("does not join instructions and a code from separate HTML parts", () => {
		const { text, links } = evidence(
			[
				"--B",
				"Content-Type: text/html",
				"",
				"Your verification code is",
				"--B",
				"Content-Type: text/html",
				"",
				"482913",
				"--B--",
			].join("\r\n"),
			'multipart/mixed; boundary="B"',
		);
		expect(text).toBe("");
		expect(links[0]?.malformed).toBe(true);
	});

	it("never cuts a code into a shorter token at the visible text bound", () => {
		const { text } = evidence(
			`<p>${"x".repeat(8160)}</p><p>Your verification code is 482913123.</p>`,
		);
		expect(text).not.toContain("4829");
		expect(text.length).toBeLessThanOrEqual(8192);
	});

	it("abstains for broken, ambiguous or oversized HTML", () => {
		for (const html of [
			'<a href="https://example.test/login">Sign in',
			'<a href="https://example.test" href="https://other.test">Sign in</a>',
			'<div hidden><a href="https://example.test/login">Sign in</a>',
			"<!-- unclosed",
			'<a href="x" '.repeat(20_000),
			"<div>".repeat(100),
			`${link}${"x".repeat(256 * 1024)}`,
		]) {
			const { text, links } = evidence(html);
			expect(text).toBe("");
			expect(links[0]?.malformed).toBe(true);
			expect(anchors(html)).toEqual([]);
		}
	});
});

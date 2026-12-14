// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isProtectedFromAutoRouting } from "../src/account/routing";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { writeObject } from "../src/jmap/objects";
import { parseEmail } from "../src/mailcore";
import { loginAnchors } from "../src/push/links";
import { alertReason } from "../src/push/policy";
import { detectLogin, runTriage } from "../src/triage";
import { configuredSplits } from "./starterFixtures";

const sender = "notify@service.example";
const signer = "dse_na4@docusign.net";
const own = ["alex@household.test"];
const signingRule =
	'(from:@docusign.net or from:@docusign.com) and (reason:"document signing" or sender:"via docusign" or subject:"complete with docusign" or subject:"please docusign" or subject:"signature requested")';
function message(from: string, subject: string, html: string) {
	const raw = new TextEncoder().encode(
		[
			"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=" + from.split("@")[1],
			"From: <" + from + ">",
			"To: " + own[0],
			"Subject: " + subject,
			"Content-Type: text/html; charset=utf-8",
			"",
			html,
			"",
		].join("\r\n"),
	);
	const parsed = parseEmail(raw);
	return { parsed, raw, links: loginAnchors(raw, parsed) };
}

const documents = [
	[
		signer,
		"Complete with DocuSign: Agreement 183449",
		'<p>Review and sign this document.</p><a href="https://na4.docusign.net/Signing/EmailStart.aspx?token=abc">Review Document</a><p>Alternate signing method: enter the security code 748192.</p>',
	],
	[
		signer,
		"Signature requested",
		'<p>Waiting for your signature.</p><a href="https://docusign.net/signing/start?code=abc">Continue to DocuSign</a>',
	],
	[
		signer,
		"Completed: Please DocuSign the renewal",
		'<a href="https://docusign.net/Signing/complete?token=xyz">View completed document</a>',
	],
	[
		"dse@docusign.com",
		"Agreement 204581",
		'<p>Someone sent you a document.</p><a href="https://docusign.com/Signing?token=abc">Review documents</a>',
	],
	[
		"no-reply@sign.example",
		"Please sign this document",
		'<a href="https://sign.example/confirm?token=xyz">Confirm signature</a>',
	],
] as const;
const notices = [
	[
		sender,
		"New login from Chrome",
		'<p>If this wasn’t you, secure your account.</p><a href="https://service.example/login/activity?token=xyz">Review login</a>',
	],
	[
		sender,
		"You just logged in to Service",
		'<p>Device ID 482913</p><a href="https://service.example/login">Sign in</a>',
	],
	[
		sender,
		"Security alert",
		'<p>We noticed a new sign-in from a new device. If you don’t recognize this, secure your account.</p><a href="https://service.example/login?token=abc">Check activity</a>',
	],
	[
		sender,
		"A login was detected",
		'<p>Someone just logged into your account.</p><a href="https://service.example/login">Sign in</a>',
	],
	[
		sender,
		"New device login",
		'<a href="https://service.example/login?token=abc">Review activity</a>',
	],
	[
		sender,
		"Successful sign-in",
		'<p>Port 55322</p><a href="https://service.example/reset-password?token=abc">Reset your password</a>',
	],
] as const;

describe("Notification or sign-in challenge", () => {
	it("does not extract links, fallback security codes or IDs from completed logins and document workflows", () => {
		for (const [from, subject, html] of [...documents, ...notices]) {
			const { parsed, raw } = message(from, subject, html);
			expect(detectLogin(parsed, { authFrom: from, raw, senderPrior: 3 }), subject).toMatchObject({
				tier: "none",
				code: null,
				links: [],
			});
		}
	});

	it("keeps notices in Other on delivery and re-sort, and respects an account's document rule", async () => {
		await runInDurableObject(namedStub(env, "login-notice"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			for (const personal of [false, true]) {
				if (personal) {
					const value = configuredSplits.map((s) =>
						s.id === "admin"
							? {
									...s,
									overrides: {
										...s.overrides,
										always: `${s.overrides?.always} or (${signingRule})`,
									},
								}
							: s,
					);
					store.tx(() =>
						writeObject(store, "Setting", { id: "splits", key: "server.splits", value }, "c"),
					);
				}
				for (const [from, subject, html] of [...documents, ...notices]) {
					const { raw, parsed, links } = message(from, subject, html);
					for (const t of [
						runTriage(store, parsed, own, links),
						runTriage(store, parsed, own, [], [], "", undefined, undefined, raw),
					]) {
						expect(t, subject).toMatchObject({
							category:
								personal && (from === signer || from === "dse@docusign.com") ? "admin" : "other",
							importance: "normal",
							facts: [],
						});
						expect(alertReason(store, parsed), subject).toBeNull();
						expect(isProtectedFromAutoRouting(parsed, t), subject).toBe(true);
					}
				}
			}
		});
	});

	it("preserves actual challenges, and keeps suspicious activity important without a login action", async () => {
		await runInDurableObject(namedStub(env, "login-request"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			for (const [from, subject, body, kind] of [
				[sender, "New login attempt", "Enter this verification code to sign in: 482913.", "code"],
				[signer, "Your DocuSign verification code", "Your verification code is 482913.", "code"],
				[
					sender,
					"Approve new sign-in",
					'<a href="https://service.example/login?token=abc">Approve sign-in</a>',
					"loginLink",
				],
				[
					sender,
					"Your password reset link",
					'<a href="https://service.example/reset-password?token=abc">Reset your password</a>',
					"loginLink",
				],
				[
					sender,
					"Your link",
					'<a href="https://service.example/auth/callback?token=abc">Sign in to Service</a>',
					"loginLink",
				],
			] as const) {
				const { raw, parsed, links } = message(from, subject, body);
				for (const t of [
					runTriage(store, parsed, own, links),
					runTriage(store, parsed, own, [], [], "", undefined, undefined, raw),
				]) {
					expect(t, subject).toMatchObject({
						category: "code",
						importance: "high",
						facts: [{ kind }],
					});
				}
			}
			const { parsed, links } = message(
				sender,
				"Suspicious login detected",
				'<a href="https://service.example/login/activity">Review login</a>',
			);
			expect(runTriage(store, parsed, own, links)).toMatchObject({
				importance: "high",
				reason: "action required: security notice",
				facts: [],
			});
		});
	});
});

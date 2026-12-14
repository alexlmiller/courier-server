// SPDX-License-Identifier: AGPL-3.0-only
// Browser script for the consent page, and helpers shared with the admin page (src/admin/app.ts).
// Served as files so both pages can run with `script-src 'self'`.

export const B64URL = `
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
`;

export const AUTHORIZE_JS = `"use strict";
${B64URL}
const form = document.getElementById("consent");
const status = document.getElementById("status");
// No approve button when no passkey is set up yet.
const approve = document.getElementById("approve");
if (approve) approve.onclick = async () => {
	try {
		status.textContent = "";
		const ids = JSON.parse(form.dataset.ids);
		const cred = await navigator.credentials.get({ publicKey: {
			challenge: unb64u(form.dataset.challenge),
			rpId: form.dataset.rp,
			userVerification: "required",
			allowCredentials: ids.map((id) => ({ type: "public-key", id: unb64u(id) })),
		} });
		const r = cred.response;
		form.elements.assertion.value = JSON.stringify({
			id: cred.id,
			clientDataJSON: b64u(r.clientDataJSON),
			authenticatorData: b64u(r.authenticatorData),
			signature: b64u(r.signature),
		});
		form.elements.decision.value = "approve";
		form.submit();
	} catch (e) {
		status.textContent = "Passkey check didn't finish: " + e.message;
	}
};
`;

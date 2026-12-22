// SPDX-License-Identifier: AGPL-3.0-only
// Authorization code + PKCE. Persist the public client ID across OAuth sessions and keep the
// bearer session in sessionStorage (tab-scoped) so reloads and mobile Safari backgrounding keep
// you signed in until expiry or explicit Lock / Sign out.
import { connect, type WebClient } from "./transport.js";

import { required } from "./ui.js";

const redirect = new URL("/webmail/", location.origin).href;
const login = required<HTMLDialogElement>("login");
const status = required("status");
const signin = required<HTMLButtonElement>("signin");
const registration = "courier.webmail.client";
const pending = "courier.webmail.pkce";
const sessionStore = "courier.webmail.session";
let token = "";
let principal = "";
let expires = 0;
let expireTimer: number | undefined;

function saveSession() {
	try {
		if (token && expires > Date.now()) {
			sessionStorage.setItem(sessionStore, JSON.stringify({ token, principal, expires }));
		} else {
			sessionStorage.removeItem(sessionStore);
		}
	} catch {
		// Browsers can restrict sessionStorage; keep in memory.
	}
}

function lock(reason: string) {
	token = "";
	expires = 0;
	clearTimeout(expireTimer);
	try {
		sessionStorage.removeItem(sessionStore);
	} catch {}
	status.textContent = reason;
	if (!login.open) login.showModal();
}

export function lockSession() {
	lock("Tab locked. Sign in to continue.");
}

async function request(path: string, init: RequestInit = {}, sent = token) {
	const headers = new Headers(init.headers);
	if (path.startsWith("/jmap/")) {
		if (!sent) throw new Error("Sign in to continue.");
		headers.set("Authorization", `Bearer ${sent}`);
	}
	const response = await fetch(path, {
		...init,
		mode: "same-origin",
		redirect: "manual",
		cache: "no-store",
		headers,
	});
	if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) {
		if (token === sent) lock("Your session ended. Sign in again to continue.");
		throw new Error("Sign in again to continue.");
	}
	if (!response.ok) throw new Error(`Mail request failed (HTTP ${response.status}).`);
	return response;
}

function save(blob: Blob, name: string) {
	const url = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
	const link = document.createElement("a");
	link.download = name.replace(/[\\/]/g, "_") || "download";
	link.href = url;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function encode(bytes: Uint8Array) {
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

interface Attempt {
	state: string;
	verifier: string;
	clientId: string;
}
async function authorize() {
	let id = localStorage.getItem(registration);
	if (!id) {
		const response = await request("/oauth/register", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Courier Webmail",
				redirect_uris: [redirect],
				token_endpoint_auth_method: "none",
			}),
		});
		id = ((await response.json()) as { client_id: string }).client_id;
		if (!id) throw new Error("Could not register webmail.");
		localStorage.setItem(registration, id);
	}
	const state = encode(crypto.getRandomValues(new Uint8Array(32)));
	const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = encode(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
	);
	const query = new URLSearchParams({
		response_type: "code",
		client_id: id,
		redirect_uri: redirect,
		scope: "jmap",
		state,
		code_challenge_method: "S256",
		code_challenge: challenge,
	});
	return {
		url: `/authorize?${query}`,
		attempt: { state, verifier, clientId: id },
	};
}

async function exchange(attempt: Attempt, q: URLSearchParams) {
	const code = q.get("code");
	if (!code || q.get("state") !== attempt.state)
		throw new Error("Sign-in was canceled or expired.");
	const response = await request("/oauth/token", {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: attempt.clientId,
			code,
			code_verifier: attempt.verifier,
			redirect_uri: redirect,
		}),
	});
	const result = (await response.json()) as {
		access_token: string;
		expires_in: number;
	};
	if (!result.access_token || !(result.expires_in > 0))
		throw new Error("The server did not issue a session.");
	// Validate the principal before any old autosave can use the new grant.
	let candidate = result.access_token;
	const next = await connect(
		(path, init) => request(path, init, candidate || token),
		save,
		principal,
	);
	principal = next.primary;
	token = candidate;
	candidate = "";
	expires = Date.now() + result.expires_in * 1000;
	saveSession();
	clearTimeout(expireTimer);
	expireTimer = window.setTimeout(checkExpiry, result.expires_in * 1000 + 50);
	return next;
}

function checkExpiry() {
	if (token && Date.now() >= expires) lock("Your session ended. Sign in again to continue.");
}

// Open a separate window for renewal so expiring a token never discards an editor.
// Bind the callback to both the window and origin before checking the random state.
function waitForCallback(popup: Window) {
	return new Promise<URLSearchParams>((resolve, reject) => {
		const timer = setInterval(() => {
			if (popup.closed) {
				stop();
				reject(new Error("Sign-in window closed."));
			}
		}, 500);
		function stop() {
			clearInterval(timer);
			window.removeEventListener("message", receive);
		}
		function receive(e: MessageEvent) {
			if (e.origin !== location.origin || e.source !== popup || typeof e.data?.courier !== "string")
				return;
			stop();
			popup.close();
			resolve(new URLSearchParams(e.data.courier));
		}
		window.addEventListener("message", receive);
	});
}

export function start(ready: (client: WebClient) => Promise<void>) {
	const q = new URLSearchParams(location.search);
	const callback = q.has("code") || q.has("error");
	if (callback) {
		history.replaceState(null, "", redirect);
		if (window.opener && !sessionStorage.getItem(pending)) {
			window.opener.postMessage({ courier: q.toString() }, location.origin);
			return;
		}
	}
	document.addEventListener("visibilitychange", checkExpiry);
	window.addEventListener("pageshow", checkExpiry);
	if (location.search === "?signed-out=local") {
		status.textContent =
			"Signed out in this tab. Could not confirm revocation. Check Devices in Admin.";
		history.replaceState(null, "", redirect);
	}
	login.oncancel = (e) => e.preventDefault();
	login.showModal();

	async function restoreSaved() {
		let stored: {
			token?: string;
			principal?: string;
			expires?: number;
		} | null = null;
		try {
			const raw = sessionStorage.getItem(sessionStore);
			if (raw) stored = JSON.parse(raw);
		} catch {}
		if (!stored?.token || !(stored.expires && stored.expires > Date.now() + 5000)) {
			try {
				sessionStorage.removeItem(sessionStore);
			} catch {}
			return;
		}
		signin.disabled = true;
		status.textContent = "Resuming session…";
		const candidate = stored.token;
		try {
			const next = await connect(
				(path, init) => request(path, init, candidate),
				save,
				stored.principal || undefined,
			);
			principal = next.primary;
			token = candidate;
			expires = stored.expires;
			saveSession();
			clearTimeout(expireTimer);
			expireTimer = window.setTimeout(checkExpiry, Math.max(50, expires - Date.now() + 50));
			await ready(next);
			login.close();
		} catch {
			lock("Sign in to read your mail in this tab.");
		} finally {
			signin.disabled = false;
		}
	}

	async function signIn(resume?: Attempt) {
		const renewal = expires !== 0;
		const popup = renewal ? window.open("", "_blank", "popup,width=520,height=660") : null;
		signin.disabled = true;
		status.textContent = renewal ? "Finish signing in in the new window." : "Connecting…";
		try {
			if (!resume) {
				if (renewal && !popup)
					throw new Error("Allow the sign-in window to continue without closing your draft.");
				const { url, attempt } = await authorize();
				if (!popup) {
					// A first sign-in can navigate this tab, including on mobile with popups blocked.
					sessionStorage.setItem(pending, JSON.stringify(attempt));
					location.assign(url);
					return;
				}
				popup.location.href = url;
				await ready(await exchange(attempt, await waitForCallback(popup)));
			} else {
				await ready(await exchange(resume, q));
			}
			login.close();
		} catch (error) {
			popup?.close();
			localStorage.removeItem(registration);
			lock(error instanceof Error ? error.message : "Could not sign in.");
		} finally {
			signin.disabled = false;
		}
	}
	signin.onclick = () => void signIn();
	const saved = sessionStorage.getItem(pending);
	sessionStorage.removeItem(pending);
	if (callback && saved) void signIn(JSON.parse(saved));
	else if (!callback) void restoreSaved();
}

export async function signOut() {
	const sent = token;
	lock("Signing out…");
	signin.disabled = true;
	try {
		await request(
			"/grants/current/revoke",
			{ method: "POST", headers: { Authorization: "Bearer " + sent } },
			sent,
		);
		location.replace(redirect);
	} catch {
		location.replace(`${redirect}?signed-out=local`);
	}
}

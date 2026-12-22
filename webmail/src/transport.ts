// SPDX-License-Identifier: AGPL-3.0-only
import type { Client } from "./client.js";
import type { Identity } from "./types.js";

const jmap = "urn:ietf:params:jmap:";
const ext = "https://alexmiller.net/jmap/";
interface Session {
	primaryAccounts: Record<string, string>;
	capabilities: Record<string, object>;
	accounts: Record<
		string,
		{
			name: string;
			isPersonal: boolean;
			isReadOnly: boolean;
			accountCapabilities: Record<string, Record<string, unknown>>;
		}
	>;
}

export interface WebClient extends Client {
	inboxSplits: boolean;
	primary: string;
	name: string;
	shares: string[];
	select: (id: string) => WebClient;
	discover: () => Promise<WebClient>;
}

type Requester = (path: string, init?: RequestInit) => Promise<Response>;
type MethodResult = {
	methodResponses: [string, { type?: string; description?: string }, string][];
};

// First-party client. The server and browser ship together, so all requests use fixed
// same-origin routes. No bearer token follows a URL supplied by a message or discovery.
export async function connect(
	request: Requester,
	save?: (blob: Blob, name: string) => void,
	expectedPrincipal?: string,
): Promise<WebClient> {
	const session = (await (await request("/jmap/session")).json()) as Session;
	const primary = session.primaryAccounts[`${jmap}mail`] ?? "";
	if (!primary || !Object.hasOwn(session.accounts, primary))
		throw new Error("No mail account is available.");
	if (expectedPrincipal && primary !== expectedPrincipal)
		throw new Error("Sign in with the original account to resume this tab.");
	const shares = Object.keys(session.accounts).filter((id) => {
		const box = session.accounts[id];
		return id !== primary && box?.isPersonal === false && `${jmap}mail` in box.accountCapabilities;
	});
	function select(accountId: string): WebClient {
		if (accountId !== primary && !shares.includes(accountId))
			throw new Error("You no longer have access to this inbox.");
		const account = session.accounts[accountId];
		if (!account) throw new Error("No mail account is available.");
		const caps = account.accountCapabilities;
		const using = [
			`${jmap}core`,
			`${jmap}mail`,
			`${jmap}submission`,
			...[
				"activity",
				"collaboration",
				"triage",
				"facts",
				"outbound",
				"snooze",
				"settings",
				"thread-notes",
				"tracking",
				"unsubscribe",
			].map((s) => ext + s),
		].filter((cap) => cap in session.capabilities && (cap === `${jmap}core` || cap in caps));
		const id = encodeURIComponent(accountId);
		return {
			discover: () => connect(request, save, primary),
			accountId,
			primary,
			shares,
			select,
			name: account.name,
			readOnly: account.isReadOnly,
			senderAccess: caps[`${ext}outbound`]?.senderAccess === true,
			sharedDraftKey: caps[`${ext}outbound`]?.sharedDraftKey === true,
			draftEdits: caps[`${ext}activity`]?.draftEdits === true,
			has: (suffix) => using.includes(ext + suffix) || using.includes(jmap + suffix),
			inboxSplits: caps[`${ext}triage`]?.inboxSplits === true,
			async call<T>(name: string, args: Record<string, unknown> = {}) {
				// An organizer may inspect submissions for a pending draft but cannot submit.
				const submission = `${jmap}submission`;
				const check =
					(name === "EmailSubmission/query" || name === "EmailSubmission/get") &&
					!using.includes(submission) &&
					submission in session.capabilities;
				const response = await request("/jmap/api", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						using: check ? [...using, submission] : using,
						methodCalls: [[name, { ...args, accountId }, "c"]],
					}),
				});
				const { methodResponses } = (await response.json()) as MethodResult;
				// EmailSubmission/set can also produce an implicit Email/set with this call id.
				const result = methodResponses[0];
				if (result?.[2] !== "c") throw new Error(`No response for ${name}`);
				const [method, data] = result;
				if (method === "error")
					throw Object.assign(new Error(data.description || data.type || `${name} failed`), {
						type: data.type,
					});
				if (method !== name) throw new Error(`Unexpected response for ${name}`);
				return data as T;
			},
			async upload(file) {
				const response = await request(`/jmap/upload/${id}/`, {
					method: "POST",
					headers: { "Content-Type": file.type || "application/octet-stream" },
					body: file,
				});
				return (await response.json()) as {
					blobId: string;
					size: number;
					type: string;
				};
			},
			async download(blobId, name) {
				if (!save) throw new Error("Downloads are unavailable.");
				const response = await request(
					`/jmap/download/${id}/${encodeURIComponent(blobId)}/download`,
				);
				save(await response.blob(), name);
			},
			async blobUrl(blobId, type) {
				const safeType =
					type && /^image\/(png|jpeg|jpg|gif|webp|avif|bmp)$/i.test(type)
						? type
						: "application/octet-stream";
				const response = await request(
					`/jmap/download/${id}/${encodeURIComponent(blobId)}/inline?accept=${encodeURIComponent(safeType)}`,
				);
				const blob = await response.blob();
				return URL.createObjectURL(blob.slice(0, blob.size, safeType));
			},
			watch(onChange) {
				const wsCap = session.capabilities[`${jmap}websocket`] as { url?: string } | undefined;
				if (typeof WebSocket === "undefined" || !wsCap) return () => {};
				const loc = (globalThis as { location?: { protocol: string; host: string } }).location;
				const baseWsUrl = loc
					? `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}/jmap/ws`
					: wsCap.url;
				if (!baseWsUrl) return () => {};
				let closed = false;
				let socket: WebSocket | null = null;
				let retryTimer: ReturnType<typeof setTimeout> | undefined;
				let attempt = 0;
				const openSocket = async () => {
					if (closed) return;
					try {
						const res = await request("/jmap/ws-ticket", { method: "POST" });
						const { ticket } = (await res.json()) as { ticket?: string };
						if (closed || !ticket) return;
						const ws = new WebSocket(`${baseWsUrl}?ticket=${encodeURIComponent(ticket)}`, ["jmap"]);
						socket = ws;
						ws.onopen = () => {
							attempt = 0;
							ws.send(
								JSON.stringify({
									"@type": "WebSocketPushEnable",
									dataTypes: [
										"Email",
										"Mailbox",
										"Thread",
										"Snooze",
										"ThreadNote",
										"Collaboration",
									],
								}),
							);
						};
						ws.onmessage = (event) => {
							try {
								const data = JSON.parse(String(event.data)) as {
									"@type"?: string;
									changed?: Record<string, Record<string, string>>;
								};
								if (data["@type"] === "StateChange" && data.changed) onChange(data.changed);
							} catch {}
						};
						ws.onclose = (event) => {
							if (socket === ws) socket = null;
							if (closed || event.code === 1008) return;
							const delay = Math.min(30000, 2000 * 2 ** attempt++);
							retryTimer = setTimeout(() => void openSocket(), delay);
						};
						ws.onerror = () => {
							try {
								ws.close();
							} catch {}
						};
					} catch {
						if (closed) return;
						const delay = Math.min(30000, 3000 * 2 ** attempt++);
						retryTimer = setTimeout(() => void openSocket(), delay);
					}
				};
				void openSocket();
				return () => {
					closed = true;
					clearTimeout(retryTimer);
					try {
						socket?.close();
					} catch {}
					socket = null;
				};
			},
		};
	}

	return select(primary);
}

// Sender/get is authoritative even when old identities remain for sent messages.
export async function senders(client: Pick<Client, "call" | "has" | "senderAccess">) {
	if (client.senderAccess) {
		const { list, addresses, sendEnabled } = await client.call<{
			list: Identity[];
			addresses: string[];
			sendEnabled: boolean;
		}>("Sender/get");
		return {
			identities: addresses.flatMap((email) => list.filter((i) => i.email.toLowerCase() === email)),
			canSend: client.has("submission") && sendEnabled,
		};
	}
	return {
		identities: await legacyIdentities(client),
		canSend: client.has("submission"),
	};
}

async function legacyIdentities(client: Pick<Client, "call" | "has">) {
	if (!client.has("submission")) return [];
	const { list } = await client.call<{ list: Identity[] }>("Identity/get", {
		ids: null,
		properties: ["id", "email", "name", "textSignature", "htmlSignature"],
	});
	if (!client.has("settings")) return list;
	const { ids } = await client.call<{ ids: string[] }>("Setting/query", {
		filter: { key: "server.sendAs" },
	});
	if (!ids.length) return list;
	const settings = await client.call<{ list: { value: string[] }[] }>("Setting/get", { ids });
	const allowed = settings.list[0]?.value;
	if (!allowed) return list;
	// A removed address retains its Identity, but the server won't send from it.
	return allowed.flatMap((email) => list.filter((i) => i.email.toLowerCase() === email));
}

export async function identities(client: Client) {
	return (await senders(client)).identities;
}

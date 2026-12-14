// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { expect } from "vitest";
import { accountStub } from "../src/account/stub";
import { mailbox } from "../src/household/runtime";

type Frame = { "@type": string; changed?: Record<string, Record<string, string>> };

// Use the same personal AccountDO upgrade as the authenticated JMAP route.
export async function listen(person: string, dataTypes: string[] | null = null) {
	const grantId = crypto.randomUUID();
	const account = accountStub(await mailbox(env, person));
	const response = await account.fetch(
		new Request("https://mail.test/jmap/ws", {
			headers: {
				upgrade: "websocket",
				"sec-websocket-protocol": "jmap",
				"x-actor": JSON.stringify({
					kind: "device",
					grantId,
					clientId: person,
					clientName: "Courier",
				}),
				"x-session": JSON.stringify({ grantId, expiresAt: Date.now() + 60000 }),
			},
		}),
	);
	const ws = response.webSocket;
	if (!ws) throw Error(`No WebSocket: ${response.status}`);
	const frames: Frame[] = [];
	ws.accept();
	ws.addEventListener("message", (e) => {
		frames.push(JSON.parse(String(e.data)));
	});
	const enable = () => ws.send(JSON.stringify({ "@type": "WebSocketPushEnable", dataTypes }));
	enable();
	await expect.poll(() => frames[0]?.changed?.[person]).toBeDefined();
	frames.shift();
	return { ws, account, grantId, frames, enable };
}

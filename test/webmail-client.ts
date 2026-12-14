// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { connect } from "../webmail/src/transport.js";

export function testClient(save?: (blob: Blob, name: string) => void) {
	return connect(async (path, init) => {
		const url = new URL(path, "https://mail.test");
		if (url.origin !== "https://mail.test") throw new Error("Unexpected external request");
		const headers = new Headers(init?.headers);
		headers.set("authorization", "Bearer test-token");
		const response = await exports.default.fetch(new Request(url, { ...init, headers }));
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response;
	}, save);
}

// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { insertEmail } from "../src/jmap/mail";
import { CAP_CORE, CAP_MAIL, CAP_UNSUBSCRIBE } from "../src/jmap/protocol";
import { oneClickTarget } from "../src/jmap/unsubscribe";
import { parseEmail } from "../src/mailcore";

const auth =
	'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=news.example header.s=a header.b="Abcd1234"; dmarc=pass header.from=news.example';
const sig =
	"DKIM-Signature: v=1; d=news.example; s=a; h=from:list-unsubscribe:\r\n List-Unsubscribe-Post; b=Abcd1234abcd==";
const url = "https://subscriptions.example.org/choice/007?sig=x%2By,a&part=2";
const list = `List-Unsubscribe: <mailto:bye@news.example>,\r\n <${url}>`;
const post = "List-Unsubscribe-Post: List-Unsubscribe=One-Click";
function message(headers = [auth, sig, list, post]) {
	return parseEmail(
		new TextEncoder().encode(
			[
				...headers,
				"From: List <list@news.example>",
				"Subject: Weekly",
				"Content-Type: text/html",
				"",
				"<a href='https://click.example.org/offer'>Unsubscribe</a>",
			].join("\r\n"),
		),
	);
}
const routed = { receipt_id: "r", imported_by: null };
const target = (headers: string[]) =>
	oneClickTarget(message(headers), routed, "account.example.org");
afterEach(() => vi.restoreAllMocks());

it("requires both fields under the same passing signature and a trusted origin", () => {
	expect(target([auth, sig, list, post])).toEqual(new URL(url));
	expect(target([auth, sig, list])).toBe("manual");
	for (const h of [
		[auth, sig, list, post, post],
		[auth, sig, list, list, post],
		[auth, sig, list, `${post}; extra`],
		[auth, sig.replace("List-Unsubscribe-Post", "to"), list, post],
		[
			auth,
			sig.replace("list-unsubscribe:", "to:"),
			sig.replace("Abcd1234", "1234Abcd"),
			list,
			post,
		],
		[auth, sig, sig, list, post],
		[auth.replace("pass", "fail"), auth, sig, list, post],
		[auth.replace("header.s=a", "header.s=b"), sig, list, post],
		[auth.replace("header.b", "other.b"), sig, list, post],
		[auth, sig, `${list}, <https://other.example.org/>`, post],
	])
		expect(target(h)).toBe("unavailable");
	expect(oneClickTarget(message(), { receipt_id: null, imported_by: "device:test" }, "")).toBe(
		"unavailable",
	);
	expect(oneClickTarget({ ...message(), headersTruncated: true }, routed, "")).toBe("unavailable");
	const gmail = message([
		"Received: by mx.google.com with ESMTP id one",
		auth.replace("mx.cloudflare.net", "mx.google.com").replace("header.d=", "header.i=@"),
		sig,
		list,
		post,
	]);
	expect(oneClickTarget(gmail, { receipt_id: null, imported_by: "owner" }, "")).toEqual(
		new URL(url),
	);
	expect(oneClickTarget(gmail, { receipt_id: null, imported_by: "agent:demo" }, "")).toBe(
		"unavailable",
	);
});
it("never takes a footer, a non-public target or a non-HTTPS target for the POST", () => {
	for (const bad of [
		"http://public.example.org",
		"https://127.0.0.1",
		"https://a.local",
		"https://user@public.example.org",
		"https://account.example.org/admin",
		"https://public.example.org:80",
		"https://public.example.org/#token",
		"webcal://public.example.org",
	]) {
		expect(target([auth, sig, list.replace(url, bad), post])).toBe("unavailable");
	}
});

async function setup() {
	const stub = namedStub(env, `unsubscribe-${crypto.randomUUID()}`);
	const device = {
		kind: "device",
		clientId: "test",
		clientName: "test",
		grantId: "g-device",
	} as const;
	const using = [CAP_CORE, CAP_MAIL, CAP_UNSUBSCRIBE];
	await stub.jmap({ using, methodCalls: [["Mailbox/get", { accountId: "alex" }, "m"]] }, device);
	const emailId = await runInDurableObject(stub, async (_instance, state) => {
		const store = new Store(state.storage, "alex");
		const inbox = store.one<{ id: string }>("SELECT id FROM mailbox WHERE role='inbox'");
		if (!inbox) throw Error("inbox missing");
		return store.tx(() =>
			insertEmail(store, {
				blobId: "rfixture",
				receiptId: "fixture",
				parsed: message(),
				receivedAt: Date.now(),
				mailboxIds: [inbox.id],
				keywords: ["$flagged"],
			}),
		);
	});
	return async (extra = {}, agent = false) => {
		const r = await stub.jmap(
			{
				using,
				methodCalls: [
					["Email/unsubscribe", { accountId: "alex", emailId, ...extra }, "u"],
					["Email/get", { accountId: "alex", ids: [emailId], properties: ["keywords"] }, "g"],
				],
			},
			agent
				? { kind: "agent", clientId: "test", clientName: "test", tool: "jmap", grantId: "g-agent" }
				: device,
		);
		expect(r.status).toBe(200);
		const arr = JSON.parse(r.body).methodResponses;
		return { status: arr[0][1].status ?? arr[0][1].type, keywords: arr[1][1].list[0].keywords };
	};
}
it("only a device or owner can request a POST by message ID, once", async () => {
	const send = await setup();
	const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
	expect((await send({ url })).status).toBe("invalidArguments");
	expect((await send({}, true)).status).toBe("forbidden");
	expect(spy).not.toHaveBeenCalled();
	expect(await send()).toEqual({
		status: "accepted",
		keywords: { $flagged: true, "courier-unsubscribed": true },
	});
	expect((await send()).status).toBe("accepted");
	expect(spy).toHaveBeenCalledTimes(1);
	expect(spy.mock.calls[0]).toEqual([
		url,
		{
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: "List-Unsubscribe=One-Click",
			signal: expect.any(AbortSignal),
		},
	]);
});
it.each([302, 500, 0])("does not follow, retry or report success for %i", async (status) => {
	const send = await setup();
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		if (!status) throw new Error("lost response");
		return new Response(null, { status, headers: { Location: "https://other.example.org/" } });
	});
	const first = await send();
	expect(first.status).toBe(status ? "rejected" : "unknown");
	expect(first.keywords["courier-unsubscribed"]).toBeUndefined();
	expect((await send()).status).toBe("unknown");
	expect(spy).toHaveBeenCalledTimes(1);
});

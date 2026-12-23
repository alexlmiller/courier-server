// SPDX-License-Identifier: AGPL-3.0-only

import { env, reset } from "cloudflare:test";
import { expect, it } from "vitest";
import { accountStub } from "../src/account/stub";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { acceptMessage } from "../src/ingest/accept";
import { parseEmail } from "../src/mailcore";
import { required } from "../src/util/required";
import { listen } from "./household-socket";

async function setup() {
	await reset();
	const dir = directory(env);
	async function apply(action: Action) {
		const owner = await dir.human("sam@example.org", "sam");
		if (!owner) throw Error("Missing fixture login");
		await dir.apply("sam", (await dir.plan(owner, action, owner.version)).id);
	}
	await apply({
		op: "sharedInbox",
		id: "family",
		address: "family@household.test",
		members: [
			{ member: "sam", role: "organize" },
			{
				member: "lee",
				role: "read",
				create: { address: "lee@household.test", login: "lee@example.org" },
			},
		],
	});
	return { dir, apply };
}

async function deliver(accountId: string) {
	const scope = await mailbox(env, accountId);
	const address = `${accountId}@household.test`;
	const raw = new TextEncoder().encode(
		"From: sender@example.test\r\nTo: " +
			address +
			"\r\nSubject: Private subject\r\n\r\nFixture.\r\n",
	);
	const receipt = await acceptMessage(scope, raw, {
		mailFrom: "sender@example.test",
		rcptTo: address,
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const result = await accountStub(scope).ingest(receipt.receiptId, parseEmail(raw));
	expect(result.emailId).toBeTruthy();
}

it("routes incoming mail to the right login sockets, honoring each subscription", async () => {
	await setup();
	const sam = await listen("sam");
	const lee = await listen("lee", ["Email"]);
	const folders = await listen("lee", ["Mailbox"]);
	try {
		await deliver("sam");
		await expect.poll(() => sam.frames[0]?.changed?.sam?.Email).toBeTruthy();
		await deliver("family");
		await expect.poll(() => sam.frames.some((f) => f.changed?.family?.Email)).toBe(true);
		await expect.poll(() => lee.frames[0]?.changed?.family?.Email).toBeTruthy();
		await expect.poll(() => folders.frames[0]?.changed?.family?.Mailbox).toBeTruthy();
		const change = sam.frames.find((f) => f.changed?.family)?.changed?.family;
		expect(lee.frames[0]).toEqual({
			"@type": "StateChange",
			changed: { family: { Email: change?.Email } },
		});
		expect(folders.frames[0]).toEqual({
			"@type": "StateChange",
			changed: { family: { Mailbox: change?.Mailbox } },
		});
		expect(Object.keys(change ?? {}).sort()).toEqual(["Email", "Mailbox", "Thread"]);
	} finally {
		for (const s of [sam, lee, folders]) s.ws.close();
	}
});

it("drops in-flight hints on loss of access and never broadcasts private state types", async () => {
	const { dir, apply } = await setup();
	const lee = await listen("lee");
	const epoch = async () =>
		required((await dir.sharedAlertMembers("family")).find((m) => m.id === "lee")).epoch;
	const old = await epoch();
	const deliverHint = (e: number) =>
		lee.account.sharedStateChange("family", e, {
			Email: "next",
			Setting: "ignored",
			PushDevice: "ignored",
		});
	try {
		await apply({ op: "share", account: "family", member: "lee", role: "remove" });
		await deliverHint(old);
		await apply({ op: "share", account: "family", member: "lee", role: "read" });
		await deliverHint(old);
		await apply({ op: "suspend", account: "family", suspended: true });
		await deliverHint(old);
		await apply({ op: "suspend", account: "family", suspended: false });
		const current = await epoch();
		await deliverHint(current);
		await expect.poll(() => lee.frames.length).toBe(1);
		expect(lee.frames.shift()).toEqual({
			"@type": "StateChange",
			changed: { family: { Email: "next" } },
		});
		lee.ws.send(JSON.stringify({ "@type": "WebSocketPushDisable" }));
		// An ordered response fences the disable, without a sleep.
		lee.ws.send("null");
		await expect.poll(() => lee.frames[0]?.["@type"]).toBe("RequestError");
		lee.frames.shift();
		await deliverHint(current);
		lee.enable();
		await expect.poll(() => lee.frames[0]?.changed?.lee).toBeDefined();
		lee.frames.shift();
		const closed = new Promise<number>((resolve) =>
			lee.ws.addEventListener("close", (e) => resolve(e.code)),
		);
		await lee.account.revokeGrant(lee.grantId);
		expect(await closed).toBe(1008);
		await deliverHint(current);
		expect(lee.frames).toHaveLength(0);
	} finally {
		lee.ws.close();
	}
});

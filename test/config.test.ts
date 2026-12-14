// Server-stored account config: Setting keys server.sendAs and server.apnsBundleIds
// (docs/extensions/settings.md "Server keys").
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { namedStub } from "../src/account/stub";
import type { Actor } from "../src/jmap/audit";
import { CAP_SETTINGS } from "../src/jmap/protocol";

type Responses = [string, Record<string, unknown>, string][];
type Args = Record<string, unknown>;
const OBJECT = "cfg";
const AGENT: Actor = {
	kind: "agent",
	clientId: "c1",
	clientName: "Test agent",
	tool: "jmap",
	grantId: "g-c1",
};

async function jmap(methodCalls: unknown[], actor: Actor = { kind: "owner" }): Promise<Args> {
	const body = {
		using: [
			"urn:ietf:params:jmap:core",
			"urn:ietf:params:jmap:mail",
			"urn:ietf:params:jmap:submission",
			"https://alexmiller.net/jmap/apns",
			CAP_SETTINGS,
		],
		methodCalls,
	};
	const r = await namedStub(env, OBJECT).jmap(body, actor);
	const out = (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses[0];
	if (!out || out[0] === "error") throw new Error(JSON.stringify(out));
	return out[1];
}

const setting = (create: Args, actor?: Actor) =>
	jmap([["Setting/set", { accountId: "alex", create }, "s"]], actor);

async function identities(): Promise<string[]> {
	const r = await jmap([["Identity/get", { accountId: "alex" }, "i"]]);
	return (r.list as { email: string }[]).map((i) => i.email).sort();
}

describe("server config settings", () => {
	it("defaults to the deploy vars until a key exists", async () => {
		expect(await identities()).toEqual(
			String(env.ALLOWED_SENDERS)
				.split(",")
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean)
				.sort(),
		);
	});

	it("refuses agents and bad values", async () => {
		const byAgent = await setting(
			{ a: { key: "server.sendAs", value: ["x@household.test"] } },
			AGENT,
		);
		expect((byAgent.notCreated as Args).a).toMatchObject({ type: "forbidden" });
		const bad = await setting({
			upper: { key: "server.sendAs", value: ["X@household.test"] },
			unknown: { key: "server.other", value: 1 },
			bundle: { key: "server.apnsBundleIds", value: ["not a bundle"] },
		});
		const notCreated = bad.notCreated as Record<string, Args>;
		expect(Object.keys(notCreated).sort()).toEqual(["bundle", "unknown", "upper"]);
		expect(notCreated.unknown).toMatchObject({ properties: ["key"] });
		// Other keys stay uninterpreted, and agents may write them.
		const free = await setting({ c: { key: "courier.lanes", value: [] } }, AGENT);
		expect(Object.keys(free.created as Args)).toEqual(["c"]);
	});

	it("adds send-as addresses without a deploy, and agents can't remove them", async () => {
		const created = await setting({
			s: { key: "server.sendAs", value: ["alex@household.test", "alex@second.test"] },
		});
		const id = ((created.created as Args).s as Args).id as string;
		expect(await identities()).toContain("alex@second.test");

		const upd = await jmap([
			[
				"Setting/set",
				{
					accountId: "alex",
					update: {
						[id]: { value: ["alex@household.test", "alex@second.test", "a@owner.example"] },
					},
				},
				"u",
			],
		]);
		expect(Object.keys(upd.updated as Args)).toEqual([id]);
		expect(await identities()).toContain("a@owner.example");

		const gone = await jmap([["Setting/set", { accountId: "alex", destroy: [id] }, "d"]], AGENT);
		expect((gone.notDestroyed as Args)[id]).toMatchObject({ type: "forbidden" });
		const agentUpd = await jmap(
			[
				[
					"Setting/set",
					{ accountId: "alex", update: { [id]: { value: ["evil@example.com"] } } },
					"u",
				],
			],
			AGENT,
		);
		expect((agentUpd.notUpdated as Args)[id]).toMatchObject({ type: "forbidden" });
	});

	it("checks PushDevice bundle ids against server.apnsBundleIds", async () => {
		await setting({ b: { key: "server.apnsBundleIds", value: ["net.alexmiller.courier"] } });
		const reg = await jmap([
			[
				"PushDevice/set",
				{
					accountId: "alex",
					create: {
						ok: { deviceToken: "ab".repeat(32), bundleId: "net.alexmiller.courier" },
						other: { deviceToken: "cd".repeat(32), bundleId: "com.example.other" },
					},
				},
				"d",
			],
		]);
		expect(Object.keys(reg.created as Args)).toEqual(["ok"]);
		expect(Object.keys(reg.notCreated as Args)).toEqual(["other"]);
	});
});

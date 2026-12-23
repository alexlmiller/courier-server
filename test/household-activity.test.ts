// SPDX-License-Identifier: AGPL-3.0-only

import { env, reset } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { activityRoutes } from "../src/household/activity";
import { type Action, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { multiRequest } from "../src/household/shared";
import { CAP_CORE, CAP_MAIL } from "../src/jmap/protocol";
import { required } from "../src/util/required";

describe("Shared activity", () => {
	it("shows only shared boxes, escapes folder names, and stops serving pages and status when the member loses access", async () => {
		await reset();
		const base = env;
		const dir = directory(base);
		const owner = async () => required(await dir.human("sam@example.org", "subject-sam"));
		async function apply(action: Action) {
			const session = await owner();
			const plan = await dir.plan(session, action, session.version);
			await dir.apply("sam", plan.id);
		}
		await apply({ op: "account", id: "family", address: "family@household.test" });
		await apply({ op: "share", member: "sam", account: "family", role: "organize" });
		const scoped = await mailbox(base, "sam", await owner());
		scoped.BASE_ENV = base;
		const result = await multiRequest(
			scoped,
			{
				using: [CAP_CORE, CAP_MAIL],
				methodCalls: [
					[
						"Mailbox/set",
						{ accountId: "family", create: { trips: { name: "Trips <em>test" } } },
						"c",
					],
				],
			},
			{ kind: "owner" },
		);
		expect(result.status).toBe(200);
		const get = (path: string) => activityRoutes.request(`/admin/activity/${path}`, {}, scoped);
		expect(await (await get("")).text()).toContain("family@household.test");
		expect((await get("box/sam")).status).toBe(404);
		expect((await get("box/family?before=-1")).status).toBe(400);
		expect(await (await get("box/family/membership")).text()).toBe("member");
		const page = await get("box/family");
		expect(page.headers.get("cache-control")).toBe("no-store");
		const body = await page.text();
		expect(body).toContain("You (sam)");
		expect(body).toContain("Created a folder");
		expect(body).toContain("Show folder changes (");
		expect(body).toContain("Only folder changes on this page.");
		expect(body).toContain('<li class="folder">');
		expect(body).toContain("Trips &lt;em&gt;");
		await apply({ op: "share", member: "sam", account: "family", role: "remove" });
		expect((await get("box/family")).status).toBe(404);
		expect((await get("box/family/membership")).status).toBe(404);
	});
});

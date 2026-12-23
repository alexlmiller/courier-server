// SPDX-License-Identifier: AGPL-3.0-only

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { describeActivity } from "../src/household/activity";
import { PAGE_SIZE, readActivity } from "../src/household/activity-log";
import { required } from "../src/util/required";

describe("Shared activity", () => {
	it("keeps the original submitter across both activity cursors", async () => {
		await runInDurableObject(namedStub(env, "activity-senders"), async (_instance, state) => {
			const store = new Store(state.storage, "family");
			store.policy.shared = true;
			const after = store.tx(() => {
				store.as("member:lee").change("EmailSubmission", "one", "c");
				store.as("agent:sam:key:school").change("EmailSubmission", "two", "c");
				return store.as("member:sam").change("Email", "one", "c");
			});
			store.tx(() => {
				store.change("EmailSubmission", "two", "u");
				store.change("EmailSubmission", "one", "u");
				store.change("EmailSubmission", "no-creation", "u");
			});
			const forward = readActivity(store, after);
			expect(forward).toMatchObject([
				{ item: "two", actor: "server", requestedBy: "agent:sam:key:school" },
				{ item: "one", actor: "server", requestedBy: "member:lee" },
				{ item: "no-creation", actor: "server", requestedBy: null },
			]);
			const page = readActivity(store, after, Number.MAX_SAFE_INTEGER);
			expect(page.reverse().map((r) => r.requestedBy)).toEqual(forward.map((r) => r.requestedBy));
		});
	});
	it("identifies a removed draft from its own prior snapshot on an earlier page", async () => {
		await runInDurableObject(namedStub(env, "activity-drafts"), async (_instance, state) => {
			const store = new Store(state.storage, "family", "member:lee");
			store.policy.shared = true;
			store.tx(() => {
				store.run("INSERT INTO email_keyword(email_id,keyword) VALUES (?,?)", "draft", "$draft");
				store.change("Email", "draft", "c");
				for (let i = 0; i < PAGE_SIZE; i++) store.change("Mailbox", `box${i}`, "u");
				store.change("Email", "draft", "d");
				store.change("Email", "other", "d");
			});
			const recent = readActivity(store, 0, Number.MAX_SAFE_INTEGER);
			expect(recent.slice(0, 2).map(describeActivity)).toEqual([
				"Deleted a message",
				"Removed a draft",
			]);
		});
	});
	it("distinguishes read, reply flags and send outcomes across pagination boundaries", async () => {
		await runInDurableObject(namedStub(env, "activity-history"), async (_instance, state) => {
			const store = new Store(state.storage, "alex", "member:sam");
			store.policy.shared = true;
			const bob = store.as("member:bob");
			store.tx(() => {
				store.change("Email", "item", "c");
				for (let i = 0; i < PAGE_SIZE; i++) store.change("Mailbox", `box${i}`, "c");
				bob.run("INSERT INTO email_keyword(email_id,keyword) VALUES (?,?)", "item", "$seen");
				bob.change("Email", "item", "u");
				store.run("INSERT INTO email_keyword(email_id,keyword) VALUES (?,?)", "item", "$answered");
				store.change("Email", "item", "u");
			});
			const newest = readActivity(store, 0, Number.MAX_SAFE_INTEGER);
			expect(newest).toHaveLength(PAGE_SIZE);
			expect(newest[1]?.actor).toBe("member:bob");
			expect(describeActivity(required(newest[1]))).toBe("Marked read");
			expect(describeActivity(required(newest[0]))).toBe("Marked as replied");
			const older = readActivity(store, 0, required(newest.at(-1)).seq);
			expect(older.at(-1)?.item).toBe("item");
			const forward = readActivity(store, required(newest[1]).seq);
			expect(forward).toHaveLength(1);
			expect(forward[0]).not.toHaveProperty("previous");
			const sent = {
				...required(newest[0]),
				kind: "EmailSubmission",
				detail: { state: "accepted" },
			};
			expect(describeActivity(sent)).toBe("Send accepted");
			expect(describeActivity({ ...sent, detail: { state: "unknown" } })).toContain("unknown");
			expect(() => readActivity(store, 0, -1)).toThrow("Invalid activity cursor");
		});
	});
});

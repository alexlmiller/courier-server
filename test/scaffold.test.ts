import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { MIGRATIONS, migrate } from "../src/account/migrations";

describe("scaffold", () => {
	it("answers health checks", async () => {
		const res = await exports.default.fetch(new Request("https://mail.test/healthz"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("refuses a newer mailbox schema without changing its version", async () => {
		const stub = env.ACCOUNT.getByName("newer-mailbox");
		await runInDurableObject(stub, async (_instance, { storage }) => {
			const future = MIGRATIONS.length + 1;
			storage.sql.exec("UPDATE _schema SET version = ?", future);
			expect(() => migrate(storage)).toThrow("Unsupported mailbox schema");
			expect(storage.sql.exec("SELECT version FROM _schema").one().version).toBe(future);
		});
	});

	it("migrates a new AccountDO to the latest schema", async () => {
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("test-account"));
		await runInDurableObject(stub, async (instance: AccountDO, state) => {
			expect(await instance.getSchemaVersion()).toBe(MIGRATIONS.length);
			const tables = state.storage.sql
				.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
				.toArray()
				.map((r) => r.name);
			expect(tables).toEqual(expect.arrayContaining(["meta", "email", "receipt", "outbox", "job"]));
		});
	});
});

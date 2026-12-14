// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { configuration, digest, operations, planFor, target } from "../scripts/installer/plan.mjs";
import { schemaVersion } from "../scripts/installer/schema.mjs";
import { run } from "./upgrade.mjs";

const first = "00000000-0000-4000-a000-000000000001";
const second = "00000000-0000-4000-a000-000000000002";
function fixture() {
	const t = target({
		account: "a".repeat(32),
		domain: "example.org",
		owner: "ops@example.net",
		address: "owner@example.org",
	});
	const plan = planFor(
		t,
		{ zone: "b".repeat(32), team: "team.cloudflareaccess.com", mail: {} },
		{ version: "v1", schemaVersion: schemaVersion() },
	);
	const ids = Object.fromEntries(operations(plan).map((op) => [op.key, { id: op.name }]));
	ids.worker.version = first;
	ids.admin.aud = "admin";
	ids.root.aud = "root";
	const template = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
	const config = configuration(template, plan, ids);
	const bindings = [
		...Object.entries(config.vars).map(([name, text]) => ({ name, text, type: "plain_text" })),
		...["ACCOUNT", "DIRECTORY", "INGEST_QUEUE", "BLOBS", "OAUTH_KV"].map((name) => ({ name })),
		...["INSTALL_KEY", "BACKUP_HMAC_KEY"].map((name) => ({ name, type: "secret_text" })),
	];
	const f = {
		state: { plan, ids },
		install: digest(plan).slice(0, 24),
		config,
		template,
		tool: "tool",
		options: { account: t.account, host: t.host },
		release: { version: "v2", sqlite: "hash", schemaVersion: schemaVersion() },
		live: first,
		saved: [],
		uploads: [],
		changes: [],
		bindings: { [first]: bindings, [second]: structuredClone(bindings) },
		build(tag) {
			if (tag) f.uploads.push(tag);
			return { hash: tag && f.different ? "other" : "bundle", version: tag ? second : undefined };
		},
		async verify(_plan, active) {
			return {
				status: active.worker.version === f.live && !f.failed ? "pending" : "failed",
				collisions: [],
				steps: [{ id: "owner", status: "manual" }],
			};
		},
		active: async () => ({ version: f.drift ? "other" : f.live }),
		unchanged() {},
		save() {
			f.saved.push(structuredClone(f.state));
		},
		api: {
			async get(path) {
				const id = path.split("/").at(-1);
				return { id, resources: { bindings: f.bindings[id] } };
			},
			async create(path, body, method) {
				assert.equal(method, "POST");
				assert.equal(path, `/accounts/${t.account}/workers/scripts/courier/deployments`);
				assert.ok(f.saved.at(-1).ids.pendingUpgrade);
				assert.equal(body.versions[0].percentage, 100);
				f.changes.push(body);
				if (!f.rejected) f.live = body.versions[0].version_id;
				if (f.interrupted) throw new Error("interrupted");
			},
		},
	};
	f.command = (command, options = {}) =>
		run({ ...f, command, options: { ...f.options, ...options } });
	f.approval = async (options = {}) => ({
		...options,
		approve: (await f.command("plan", options)).change,
		checkpoint: "backup-20261213",
		compatible: true,
	});
	return f;
}
test("plan only compares the reviewed installation and a dry run", async () => {
	const f = fixture();
	const summary = await f.command("plan");
	assert.equal(summary.traffic, 100);
	assert.equal(summary.from.version, first);
	assert.equal(summary.target.release.bundle, "bundle");
	assert.equal(f.saved.length + f.changes.length + f.uploads.length, 0);
	assert.ok(!JSON.stringify(summary).includes("ops@example.net"));
});
test("refuses other accounts, hosts, routes, migrations or an unrecognized config", async () => {
	const f = fixture();
	await assert.rejects(f.command("plan", { account: "another" }), /--account/);
	await assert.rejects(f.command("plan", { host: "other.example.org" }), /--host/);
	for (const extra of [
		{ routes: [] },
		{ workers_dev: true },
		{ vars: {} },
		{ migrations: [] },
		{ build: { command: "anything" } },
	]) {
		const original = f.config;
		f.config = { ...original, ...extra };
		await assert.rejects(f.command("plan"), /configuration|config/);
		f.config = original;
	}
	assert.equal(f.changes.length + f.uploads.length, 0);
});
test("requires a reviewed release, checkpoint and compatibility confirmation", async () => {
	const f = fixture();
	const opts = await f.approval();
	for (const bad of [{ approve: "wrong" }, { checkpoint: "" }, { compatible: false }]) {
		await assert.rejects(f.command("apply", { ...opts, ...bad }), /checkpoint/);
	}
	f.release.version = "v3";
	await assert.rejects(f.command("apply", opts), /checkpoint/);
	assert.equal(f.uploads.length, 0);
});
test("activation requires identical bundles and bindings and a stable live deployment", async () => {
	const f = fixture();
	const opts = await f.approval();
	f.different = true;
	await assert.rejects(f.command("apply", opts), /reviewed build/);
	f.different = false;
	f.drift = true;
	await assert.rejects(f.command("apply", opts), /Live version/);
	f.drift = false;
	f.bindings[second].pop();
	await assert.rejects(f.command("apply", opts), /recovery bindings/);
	assert.equal(f.changes.length, 0);
});
test("updates the verified version and rolls back only to the prior recorded version", async () => {
	const f = fixture();
	await assert.rejects(f.command("plan", { rollback: true }), /previous version/);
	const result = await f.command("apply", await f.approval());
	assert.equal(result.version, second);
	assert.equal(result.previous, first);
	assert.equal(f.state.ids.worker.version, second);
	assert.equal(f.state.ids.previousWorker.version, first);
	const old = await f.command("apply", await f.approval({ rollback: true }));
	assert.equal(old.version, first);
	assert.equal(f.uploads.length, 1);
	assert.equal(f.changes.length, 2);
	assert.equal(f.state.ids.pendingUpgrade, undefined);
});
test("verify reconciles an interrupted successful change without replay", async () => {
	const f = fixture();
	const options = await f.approval();
	f.interrupted = true;
	await assert.rejects(f.command("apply", options), /interrupted/);
	assert.equal(f.state.ids.worker.version, first);
	await assert.rejects(f.command("apply", options), /pending/);
	await assert.rejects(f.command("verify", { abandon: options.approve }), /checks failed/);
	assert.equal((await f.command("verify")).version, second);
	assert.equal(f.changes.length, 1);
});
test("failed promotion stays pending until explicit local reconciliation", async () => {
	const f = fixture();
	const options = await f.approval();
	f.rejected = true;
	await assert.rejects(f.command("apply", options), /checks failed/);
	await assert.rejects(f.command("verify"), /checks failed/);
	await assert.rejects(f.command("verify", { abandon: "wrong" }), /pending change/);
	const old = await f.command("verify", { abandon: options.approve });
	assert.equal(old.version, first);
	assert.equal(f.state.ids.pendingUpgrade, undefined);
	assert.equal(f.changes.length, 1);
});
test("failed installer verification or remote variable drift blocks planning", async () => {
	const f = fixture();
	f.failed = true;
	await assert.rejects(f.command("plan"), /checks failed/);
	f.failed = false;
	f.bindings[first].find((b) => b.name === "PUBLIC_ORIGIN").text = "https://other.example.org";
	await assert.rejects(f.command("plan"), /drifted/);
	assert.equal(f.changes.length + f.uploads.length, 0);
});

test("refuses a downgrade even with identical bindings and explicit compatibility confirmation", async () => {
	const f = fixture();
	f.release.schemaVersion++;
	await f.command("apply", await f.approval());
	assert.equal(f.state.ids.worker.release.schemaVersion, schemaVersion() + 1);
	await assert.rejects(f.command("plan", { rollback: true }), /older mailbox schema/);
	await assert.rejects(
		f.command("apply", { rollback: true, compatible: true }),
		/older mailbox schema/,
	);
	f.release.schemaVersion--;
	await assert.rejects(f.command("plan"), /older mailbox schema/);
	f.state.ids.previousWorker.release = { version: "old" };
	await assert.rejects(f.command("plan", { rollback: true }), /Unknown or older mailbox schema/);
	assert.equal(f.changes.length, 1);
	assert.equal(f.uploads.length, 1);
});

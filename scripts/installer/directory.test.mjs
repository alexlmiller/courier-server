// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crypt } from "../../src/household/model.ts";
import { verifyDirectory } from "./directory.mjs";

const key = randomBytes(32).toString("base64");
const ref = "directory/fixture/9.json";
const seal = (s) => crypt(key, ref, JSON.stringify(s));
async function fixture() {
	return {
		version: 9,
		owner: "sam",
		accounts: {
			sam: {
				id: "sam",
				address: "sam@example.org",
				object: "restored",
				login: "sam@example.net",
				members: {},
				suspended: false,
			},
			team: {
				id: "team",
				address: "team@example.org",
				object: "team",
				members: { sam: "send" },
				suspended: false,
			},
		},
		aliases: {
			"sam@example.org": { id: "sam", sendAs: true },
			"team@example.org": { id: "team", sendAs: true },
			"orders@example.org": { id: "team", sendAs: false },
		},
		pushEpochs: { "team:sam": 6 },
		catchAll: "team",
		plus: true,
		sending: false,
		protocols: ["jmap"],
		secrets: {
			ALERT_WEBHOOK_TOKEN: await crypt(key, "fixture:ALERT_WEBHOOK_TOKEN", "SYNTHETIC-SECRET"),
		},
		passwords: [],
		services: {},
		delegates: {},
		agentShares: [],
		audit: [],
	};
}
test("directory verification authenticates the snapshot, object reference, mapping and sealed secrets", async () => {
	const s = await fixture();
	const sealed = await seal(s);
	const r = await verifyDirectory(ref, sealed, key);
	assert.deepEqual(r.metadata, s);
	assert.deepEqual(r.counts, {
		version: 9,
		personal: 1,
		shared: 1,
		memberships: 1,
		aliases: 1,
		credentials: 1,
	});
	await assert.rejects(verifyDirectory("directory/fixture/10.json", sealed, key));
	await assert.rejects(verifyDirectory(ref, sealed, randomBytes(32).toString("base64")));
	for (const mutate of [
		(s) => s.version++,
		(s) => (s.accounts.sam.suspended = true),
		(s) => (s.accounts.sam.object = "bad:name"),
		(s) => (s.accounts.team.members.unknown = "read"),
		(s) => (s.aliases["sam@example.org"].id = "team"),
		(s) => (s.catchAll = "unknown"),
		(s) => (s.secrets.ALERT_WEBHOOK_TOKEN = "corrupt"),
		(s) => s.passwords.push({}),
	]) {
		const bad = structuredClone(s);
		mutate(bad);
		await assert.rejects(verifyDirectory(ref, await seal(bad), key));
	}
});
test("the offline command exports private metadata only on request and never prints a login or secret", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "courier-directory-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = (name) => join(root, name);
	const s = await fixture();
	writeFileSync(
		path("keys"),
		JSON.stringify({ INSTALL_KEY: key, BACKUP_HMAC_KEY: randomBytes(32).toString("base64") }),
		{ mode: 0o600 },
	);
	writeFileSync(path("snapshot"), await seal(s));
	const run = (...opts) =>
		spawnSync(
			process.execPath,
			[
				fileURLToPath(new URL("../mail.mjs", import.meta.url)),
				"verify-directory",
				ref,
				"--keys",
				path("keys"),
				"--snapshot",
				path("snapshot"),
				"--json",
				...opts,
			],
			{ encoding: "utf8" },
		);
	const basic = run();
	assert.equal(basic.status, 0, basic.stdout);
	assert.equal(JSON.parse(basic.stdout).exported, false);
	const target = path("metadata");
	const result = run("--output", target);
	assert.equal(result.status, 0, result.stdout);
	assert.equal(JSON.parse(result.stdout).exported, true);
	assert.equal(statSync(target).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), s);
	assert.equal(run("--output", target).status, 1);
	s.accounts.sam.subject = "";
	writeFileSync(path("snapshot"), await seal(s));
	const failed = run();
	assert.equal(failed.status, 1);
	for (const r of [basic, result, failed])
		assert.doesNotMatch(r.stdout + r.stderr, /sam@|SYNTHETIC-SECRET|ALERT_WEBHOOK_TOKEN/);
});

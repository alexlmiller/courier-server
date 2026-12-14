#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildWebmail } from "./build-webmail.mjs";
import { inventory } from "./installer/cloudflare.mjs";
import { login } from "./installer/login.mjs";
import { check, digest, InstallError, planFor, target } from "./installer/plan.mjs";
import { apply, describe, verify } from "./installer/run.mjs";

import { schemaVersion } from "./installer/schema.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = join(root, ".courier");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const help =
	"pnpm mail doctor|plan --account ID --domain example.org --address owner@example.org --owner recovery@example.net [--member email] [--host hostname] [--instance slug] [--mcp] [--devices] [--app-id org.example.courier] [--send] [--route] [--client-host hostname (--gateway-check ID | --public-client)]\npnpm mail keys --keys /external/path.json\npnpm mail apply|resume PLAN --approve PLAN --keys /external/path.json [--publish client-hostname] [--cutover mailbox]\npnpm mail verify PLAN\npnpm mail verify-directory directory/INSTANCE/VERSION.json --snapshot FILE --keys /external/path.json [--output /external/metadata.json]\nAdd --json for structured output and --cf to use cf and Wrangler logins. See docs/install.md.";
const string = { type: "string" },
	flag = { type: "boolean" };
const flags = {
	account: string,
	domain: string,
	address: string,
	owner: string,
	host: string,
	instance: string,
	member: { type: "string", multiple: true },
	mcp: flag,
	devices: flag,
	"app-id": { type: "string", multiple: true },
	send: flag,
	route: flag,
	"client-host": string,
	"gateway-check": string,
	"public-client": flag,
};
const execution = { keys: string, approve: string, publish: string, cutover: string };

function release() {
	buildWebmail();
	const files = [
		"package.json",
		"pnpm-lock.yaml",
		"wrangler.jsonc",
		"tsconfig.json",
		"scripts/mail.mjs",
		"scripts/build-webmail.mjs",
		"webmail/tsconfig.json",
	];
	for (const dir of ["src", "scripts/installer", "webmail/public", "webmail/src"])
		for (const file of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
			if (dir === "webmail/public" && file.name.endsWith(".js")) continue;
			if (file.name.startsWith("webmail-assets.gen.ts.")) continue;
			if (file.isFile()) files.push(relative(root, join(file.parentPath, file.name)));
		}
	return {
		version: read(join(root, "package.json")).version,
		schemaVersion: schemaVersion(),
		source: digest(
			files.sort().map((f) => [f, digest(readFileSync(join(root, f)).toString("base64"))]),
		),
	};
}

function externalPath(path) {
	check(path && isAbsolute(path), "Use an absolute path outside the checkout for recovery files.");
	const parent = realpathSync(dirname(path));
	const pathName = resolve(parent, relative(dirname(path), path));
	check(
		!pathName.startsWith(`${root}/`) && pathName !== root,
		"Store recovery material outside the repository.",
	);
	return pathName;
}
function privateFile(path, create = false) {
	const pathName = externalPath(path);
	if (create) {
		const key = () => randomBytes(32).toString("base64");
		writeFileSync(pathName, JSON.stringify({ INSTALL_KEY: key(), BACKUP_HMAC_KEY: key() }), {
			flag: "wx",
			mode: 0o600,
		});
	}
	const file = lstatSync(pathName);
	check(
		file.isFile() && !(file.mode & 0o077) && file.size < 4096,
		"Use an owner-only recovery JSON file (0600).",
	);
	const keys = read(pathName);
	check(
		Object.keys(keys).length === 2 &&
			keys.INSTALL_KEY !== keys.BACKUP_HMAC_KEY &&
			[keys.INSTALL_KEY, keys.BACKUP_HMAC_KEY].every(
				(v) => typeof v === "string" && /^[A-Za-z0-9+/]{43}=$/.test(v),
			),
		"Expected two different base64-encoded 32-byte keys in recovery JSON.",
	);
	return pathName;
}

function stateDir() {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	check(lstatSync(home).isDirectory(), "Use a local .courier directory.");
}
function save(path, value) {
	const tmp = `${path}.${randomBytes(5).toString("hex")}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
	renameSync(tmp, path);
}

function upload(config, keys, plan) {
	const path = join(home, `${config.name}.wrangler.json`);
	save(path, config);
	check(
		digest(plan.release) === digest(release()),
		"Source changed. Review a new plan before deploying.",
	);
	const result = spawnSync(
		process.execPath,
		[
			join(root, "node_modules/wrangler/bin/wrangler.js"),
			"deploy",
			"--config",
			path,
			"--secrets-file",
			keys,
		],
		{
			cwd: root,
			stdio: "ignore",
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				CI: "true",
				WRANGLER_SEND_METRICS: "false",
				WRANGLER_WRITE_LOGS: "false",
				CLOUDFLARE_ACCOUNT_ID: config.account_id,
				CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
			},
		},
	);
	check(
		result.status === 0,
		"Wrangler deploy failed. Check Worker versions, scopes and queue bindings in Cloudflare, then resume. Output withheld to protect credentials.",
	);
}

async function main() {
	const { values, positionals } = parseArgs({
		options: {
			...flags,
			...execution,
			snapshot: string,
			output: string,
			json: flag,
			cf: flag,
			help: flag,
		},
		allowPositionals: true,
	});
	const [command, id] = positionals;
	if (!command || values.help) return { status: "help", next: help };
	if (command === "verify-directory") {
		check(
			positionals.length === 2 &&
				values.snapshot &&
				Object.keys(values).every((k) => ["keys", "snapshot", "output", "json"].includes(k)),
			"See pnpm mail --help for verify-directory.",
		);
		const keys = read(privateFile(values.keys));
		const snapshot = readFileSync(values.snapshot, "utf8");
		const output = values.output === undefined ? undefined : externalPath(values.output);
		const { verifyDirectory } = await import("./installer/directory.mjs");
		let result;
		try {
			result = await verifyDirectory(id, snapshot, keys.INSTALL_KEY);
		} catch {
			throw new InstallError(
				"Directory verification failed. Check the reference, recovery key, snapshot and release.",
			);
		}
		if (output) writeFileSync(output, JSON.stringify(result.metadata), { flag: "wx", mode: 0o600 });
		return {
			status: "verified",
			...result.counts,
			exported: !!output,
			next: "Check mailbox objects and Access separately. Reissue device and agent access and app passwords.",
		};
	}
	const setup = command === "plan" || command === "doctor";
	check(
		setup || ["keys", "apply", "resume", "verify"].includes(command),
		"Unknown command. See pnpm mail --help.",
	);
	const allowed = setup
		? flags
		: command === "keys"
			? { keys: string }
			: command === "verify"
				? {}
				: execution;
	check(
		Object.keys(values).every(
			(k) => k === "json" || (k === "cf" && command !== "keys") || Object.hasOwn(allowed, k),
		),
		"Unexpected option for this command. See pnpm mail --help.",
	);
	check(
		positionals.length === (setup || command === "keys" ? 1 : 2),
		"Unexpected or missing argument. See pnpm mail --help.",
	);
	if (command === "keys") {
		privateFile(values.keys, true);
		return {
			status: "created",
			next: "Keep this file offline and protected. Do not paste keys into chat.",
		};
	}
	const [major, minor] = process.versions.node.split(".").map(Number);
	check(major > 22 || (major === 22 && minor >= 12), "Use Node 22.12 or newer.");
	const wrangler = read(join(root, "node_modules/wrangler/package.json")).version;
	check(
		wrangler === read(join(root, "package.json")).devDependencies.wrangler,
		"Run pnpm install --frozen-lockfile.",
	);
	if (command === "doctor" && !values.account)
		return {
			status: "pending",
			node: process.versions.node,
			wrangler,
			cloudflareToken: process.env.CLOUDFLARE_API_TOKEN ? "configured" : "missing",
			next: help,
		};
	if (setup) {
		const t = target(values);
		const live = await inventory(login(root, t.account, values.cf), t);
		const plan = planFor(t, live, release());
		const planId = digest(plan).slice(0, 24);
		const file = join(home, `${planId}.json`);
		let ids = {};
		try {
			ids = read(file).ids;
		} catch (e) {
			if (e.code !== "ENOENT") throw e;
		}
		const report = describe(plan, live, ids);
		if (command === "plan" && !report.collisions.length && !Object.keys(ids).length) {
			stateDir();
			try {
				writeFileSync(file, JSON.stringify({ plan, ids }), { flag: "wx", mode: 0o600 });
			} catch (e) {
				if (e.code !== "EEXIST") throw e;
			}
		}
		if (command === "doctor")
			report.next = "Run plan with the same options after resolving any issues.";
		return { node: process.versions.node, wrangler, ...report };
	}
	check(/^[a-f0-9]{24}$/.test(id), "Choose a saved plan ID.");
	const path = join(home, `${id}.json`);
	const { plan, ids } = read(path);
	check(digest(plan).slice(0, 24) === id && plan.schema === 1, "Plan changed. Review a new plan.");
	const api = login(root, plan.target.account, values.cf);
	if (command === "verify") return { planId: id, ...(await verify(plan, ids, api)) };
	check(
		digest(plan.release) === digest(release()),
		"Source changed. Use the reviewed release for resume.",
	);
	check(
		command === "resume" || !values.cutover,
		"Use resume for the separately approved mail routing change.",
	);
	check(values.approve === id, "Approve only the plan reviewed with the operator.");
	stateDir();
	const lock = join(home, "install.lock");
	writeFileSync(lock, JSON.stringify({ planId: id, pid: process.pid }), {
		flag: "wx",
		mode: 0o600,
	});
	try {
		const current = read(path);
		check(digest(current) === digest({ plan, ids }), "Progress changed. Run resume.");
		const keys = ids.worker ? null : privateFile(values.keys);
		return await apply({
			api,
			plan,
			ids,
			template: read(join(root, "wrangler.jsonc")),
			options: values,
			deploy: (config) => upload(config, keys, plan),
			save: (newIds) => save(path, { plan, ids: newIds }),
		});
	} finally {
		unlinkSync(lock);
	}
}

try {
	const report = await main();
	if (process.argv.includes("--json")) console.log(JSON.stringify(report));
	else if (report.status === "help") console.log(help);
	else console.dir(report, { depth: null, colors: false });
	if (["failed", "blocked"].includes(report.status)) process.exitCode = 1;
} catch (e) {
	const message =
		e instanceof InstallError
			? e.message
			: e.code === "EEXIST"
				? "File or install lock already exists. Never overwrite keys. Check .courier/install.lock and confirm the recorded process is stopped before clearing a stale lock."
				: e.code === "ENOENT"
					? "Missing local input. Check dependencies, saved plan and recovery file."
					: "Invalid local input or incomplete provider response. Check --help and docs/install.md.";
	if (process.argv.includes("--json"))
		console.log(JSON.stringify({ status: "failed", next: message }));
	else console.error(message);
	process.exitCode = 1;
}

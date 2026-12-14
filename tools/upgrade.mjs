#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildWebmail } from "../scripts/build-webmail.mjs";
import { checkWorker, paths } from "../scripts/installer/cloudflare.mjs";
import { login } from "../scripts/installer/login.mjs";
import {
	check,
	configuration,
	digest,
	InstallError,
	operations,
} from "../scripts/installer/plan.mjs";
import { verify as verifyInstall } from "../scripts/installer/run.mjs";

import { schemaVersion } from "../scripts/installer/schema.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const local = join(root, ".courier");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const help =
	"node tools/upgrade.mjs plan|apply|verify INSTALL_ID --account ACCOUNT --host HOST [--cf] [--json] [--rollback] [--approve CHANGE_ID --checkpoint REF --compatible]\nSee docs/upgrade.md before changing a deployment.";
const compare = (a, b) => a.name.localeCompare(b.name);

export function guard({ plan, ids }, install, options, config, template) {
	const t = plan.target;
	check(
		plan.schema === 1 && digest(plan).slice(0, 24) === install,
		"Installation plan digest changed.",
	);
	check(
		t.account === options.account && t.host === options.host,
		"Pass the installation's --account and --host explicitly.",
	);
	check(
		ids.worker?.id === t.instance && uuid.test(ids.worker.version) && !ids.deployPending,
		"Complete installation and verify the original version first.",
	);
	for (const op of operations(plan)) {
		if (op.kind !== "rules") check(ids[op.key]?.id, `Incomplete installation. Missing ${op.key}.`);
	}
	const allowed = new Set([
		"$schema",
		"main",
		"name",
		"compatibility_date",
		"compatibility_flags",
		"workers_dev",
		"preview_urls",
		"observability",
		"triggers",
		"durable_objects",
		"migrations",
		"r2_buckets",
		"queues",
		"kv_namespaces",
		"vars",
		"account_id",
		"send_email",
	]);
	check(
		Object.keys(config).every((k) => allowed.has(k)) &&
			config.account_id === t.account &&
			config.name === t.instance &&
			config.main === "../src/index.ts" &&
			config.workers_dev === false &&
			config.preview_urls === false &&
			config.vars.PUBLIC_ORIGIN === `https://${t.host}` &&
			config.vars.INSTALL_PLAN_ID === digest(plan),
		"Unexpected Worker target, public URL, build or routing configuration.",
	);
	check(
		digest(config) === digest(configuration(template, plan, ids)),
		"Generated config differs from the installer. Review migrations, bindings and configuration separately.",
	);
}

export function versionFingerprint(version, id, config) {
	check(uuid.test(id) && version?.id === id, "Could not verify Worker version ID.");
	const bindings = version.resources?.bindings;
	check(Array.isArray(bindings), "Missing Worker bindings.");
	const find = (name) => bindings.find((b) => b.name === name);
	for (const [name, text] of Object.entries(config.vars)) {
		check(
			find(name)?.type === "plain_text" && find(name)?.text === text,
			"Worker variables drifted. Review before upgrading.",
		);
	}
	check(
		["INSTALL_KEY", "BACKUP_HMAC_KEY"].every((name) => find(name)?.type === "secret_text"),
		"Required recovery bindings missing.",
	);
	const expected = new Set([
		...Object.keys(config.vars),
		"ACCOUNT",
		"DIRECTORY",
		"INSTALL_KEY",
		"BACKUP_HMAC_KEY",
		"INGEST_QUEUE",
		"BLOBS",
		"OAUTH_KV",
		...(config.send_email ? ["EMAIL"] : []),
	]);
	check(
		bindings.length === expected.size && [...expected].every(find),
		"Unexpected binding set. Review Worker configuration separately.",
	);
	// Compare names, types, resource references and plain text. Never persist provider responses.
	return digest([...bindings].sort(compare).map((binding) => Object.entries(binding).sort()));
}

// Only versions upload. This command cannot activate traffic or apply DO migrations.
// Confirm the actual uploaded bundle matches the reviewed dry run before promotion.
export function bundle(configPath, config, tag) {
	buildWebmail();
	const dir = mkdtempSync(join(tmpdir(), "courier-bundle-"));
	const output = join(dir, "wrangler.jsonl");
	const outdir = join(dir, "out");
	try {
		const args = [
			join(root, "node_modules/wrangler/bin/wrangler.js"),
			"versions",
			"upload",
			"--config",
			configPath,
			"--keep-vars",
			"--strict",
			"--outdir",
			outdir,
			...(tag ? ["--tag", tag] : ["--dry-run"]),
		];
		const result = spawnSync(process.execPath, args, {
			cwd: root,
			stdio: "ignore",
			timeout: 180000,
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				CI: "true",
				WRANGLER_SEND_METRICS: "false",
				WRANGLER_WRITE_LOGS: "false",
				WRANGLER_OUTPUT_FILE_PATH: output,
				CLOUDFLARE_ACCOUNT_ID: config.account_id,
				...(tag && process.env.CLOUDFLARE_API_TOKEN
					? { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN }
					: {}),
			},
		});
		check(
			result.status === 0,
			tag
				? "Version upload unconfirmed. Inspect staged versions before retrying. No traffic change requested."
				: "Wrangler dry run failed. Check the build, pinned dependencies and config.",
		);
		const files = readdirSync(outdir, { recursive: true, withFileTypes: true }).filter(
			(f) => f.isFile() && f.name !== "README.md" && !f.name.endsWith(".map"),
		);
		check(
			files.some((f) => f.name === "index.js"),
			"Missing compiled Worker.",
		);
		const entries = files
			.map((f) => [
				join(f.parentPath, f.name).slice(outdir.length + 1),
				digest(readFileSync(join(f.parentPath, f.name)).toString("base64")),
			])
			.sort();
		const hash = digest(entries);
		if (!tag) return { hash };
		const records = readFileSync(output, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((row) => row.type === "version-upload");
		check(
			records.length === 1 &&
				records[0].worker_name === config.name &&
				uuid.test(records[0].version_id),
			"Verify staged Worker version manually. No traffic change requested.",
		);
		return { hash, version: records[0].version_id };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function confirmLive(s, worker) {
	const report = await s.verify(s.state.plan, { ...s.state.ids, worker }, s.api);
	check(
		report.status === "pending" &&
			!report.collisions.length &&
			report.steps.every((step) => step.status !== "failed"),
		"Installer checks failed. Run pnpm mail verify for diagnostics. Check any pending rollout before retrying.",
	);
	return report.steps.filter((step) => step.status === "manual").map((step) => step.id);
}

async function finish(s) {
	const { ids } = s.state;
	const pending = ids.pendingUpgrade;
	const desired = pending?.next || ids.worker;
	const manual = await confirmLive(s, desired);
	if (pending) {
		ids.previousWorker = { ...ids.worker, release: ids.worker.release || s.state.plan.release };
		ids.worker = pending.next;
		delete ids.pendingUpgrade;
		await s.save();
	}
	return {
		status: "verified",
		version: desired.version,
		previous: ids.previousWorker?.version,
		manual,
		next: "Confirm authenticated access, mailbox reads, queues and backups. Check delivery only with consent.",
	};
}

export async function run(s) {
	const { state, api, options, command, config, install } = s;
	const { plan, ids } = state;
	guard(state, install, options, config, s.template);
	if (command === "verify") {
		if (options.abandon) {
			check(
				ids.pendingUpgrade?.change === options.abandon,
				"Choose the exact pending change to abandon.",
			);
			await confirmLive(s, ids.worker);
			delete ids.pendingUpgrade;
			await s.save();
			return { status: "abandoned", version: ids.worker.version };
		}
		return finish(s);
	}
	check(command === "plan" || command === "apply", "Choose plan, apply or verify.");
	check(!ids.pendingUpgrade, "Resolve pending deployment with verify before another change.");
	const base = `${paths(plan.target, plan.zone).scripts}/${config.name}`;
	const fingerprint = async (id) => {
		check(uuid.test(id), "Invalid Worker version ID.");
		return versionFingerprint(await api.get(`${base}/versions/${id}`), id, config);
	};
	await confirmLive(s, ids.worker);
	const previous = await fingerprint(ids.worker.version);
	const rollback = !!options.rollback;
	if (rollback)
		check(
			ids.previousWorker?.id === config.name &&
				uuid.test(ids.previousWorker?.version) &&
				ids.previousWorker.version !== ids.worker.version,
			"No compatible previous version recorded.",
		);
	const target = rollback
		? ids.previousWorker
		: { id: config.name, release: { ...s.release, bundle: s.build().hash } };
	const currentSchema = (ids.worker.release || plan.release).schemaVersion;
	const nextSchema = target.release?.schemaVersion;
	const known = (v) => Number.isSafeInteger(v) && v > 0;
	// Older receipts predate schema metadata. Allow a reviewed forward upgrade
	// from those releases, but never use an unknown version for rollback.
	check(
		known(nextSchema) &&
			((!rollback && currentSchema === undefined) ||
				(known(currentSchema) && nextSchema >= currentSchema)),
		"Unknown or older mailbox schema. Plan a compatible forward release.",
	);
	if (rollback)
		check(
			(await fingerprint(target.version)) === previous,
			"Rollback bindings differ. Plan a compatible forward release.",
		);
	const summary = {
		action: rollback ? "rollback" : "upgrade",
		install,
		account: options.account,
		host: options.host,
		worker: config.name,
		from: { version: ids.worker.version, release: ids.worker.release || plan.release },
		target,
		configHash: digest(config),
		bindingHash: previous,
		tool: s.tool,
		durableObjects: config.migrations.map((m) => m.tag),
		traffic: 100,
	};
	const change = digest(summary).slice(0, 24);
	if (command === "plan")
		return {
			status: "ready",
			change,
			...summary,
			next: "Review SQLite and directory compatibility, rehearse restore and take a fresh verified checkpoint. Approve only this target and change.",
		};
	check(
		options.approve === change &&
			options.compatible === true &&
			/^[A-Za-z0-9][A-Za-z0-9._/-]{0,160}$/.test(options.checkpoint || ""),
		"Supply --approve CHANGE_ID --checkpoint REF --compatible only after approval, verified backup and schema review.",
	);
	s.unchanged();
	const next = structuredClone(target);
	if (!rollback) {
		const staged = s.build(`courier-${change}`);
		check(
			staged.hash === target.release.bundle &&
				uuid.test(staged.version) &&
				staged.version !== ids.worker.version,
			"Staged version differs from reviewed build. Traffic unchanged.",
		);
		next.version = staged.version;
	}
	check(
		(await fingerprint(next.version)) === previous,
		"Staged bindings changed. Traffic unchanged.",
	);
	const current = await s.active(api, plan, ids);
	check(current.version === ids.worker.version, "Live version changed. Review a new plan.");
	s.unchanged();
	ids.pendingUpgrade = { change, next, checkpoint: options.checkpoint };
	await s.save();
	// Record intent before the one traffic-changing request. Never replay on a timeout.
	await api.create(
		`${base}/deployments`,
		{
			strategy: "percentage",
			versions: [{ version_id: next.version, percentage: 100 }],
			annotations: { "workers/message": `Courier ${summary.action} ${change}` },
		},
		"POST",
	);
	return finish(s);
}

async function main() {
	const flag = { type: "boolean" },
		string = { type: "string" };
	const { values: options, positionals } = parseArgs({
		options: {
			account: string,
			host: string,
			cf: flag,
			json: flag,
			help: flag,
			approve: string,
			checkpoint: string,
			rollback: flag,
			compatible: flag,
			abandon: string,
		},
		allowPositionals: true,
	});
	const [command, install] = positionals;
	if (options.help || !command) return { status: "help", next: help };
	check(
		["plan", "apply", "verify"].includes(command) &&
			positionals.length === 2 &&
			/^[a-f0-9]{24}$/.test(install),
		"Choose an installation ID. See --help.",
	);
	check(
		(command === "apply" || (!options.approve && !options.checkpoint && !options.compatible)) &&
			(command === "verify" ? !options.rollback : !options.abandon),
		"Unexpected option for this command.",
	);
	check(lstatSync(local).isDirectory(), "Use the original installation directory.");
	const file = join(local, `${install}.json`);
	check(lstatSync(file).isFile(), "Invalid installation file.");
	const state = read(file);
	const name = state.plan?.target?.instance;
	check(/^[a-z][a-z0-9-]{0,31}$/.test(name), "Invalid installation name.");
	const configPath = join(local, `${name}.wrangler.json`);
	check(lstatSync(configPath).isFile(), "Invalid Worker config.");
	const config = read(configPath);
	const template = read(join(root, "wrangler.jsonc"));
	guard(state, install, options, config, template);
	const pkg = read(join(root, "package.json"));
	const wrangler = read(join(root, "node_modules/wrangler/package.json")).version;
	check(wrangler === pkg.devDependencies.wrangler, "Install the release's pinned dependencies.");
	const source = (path) => digest(readFileSync(join(root, path), "utf8"));
	const release = {
		version: pkg.version,
		schemaVersion: schemaVersion(),
		wrangler,
		sqlite: digest(
			["src/account/migrations.ts", "src/google/schema.ts", "src/household/directory.ts"].map(
				source,
			),
		),
	};
	const tool = source("tools/upgrade.mjs");
	let saved = digest(state);
	function unchanged() {
		check(
			digest(read(file)) === saved &&
				digest(read(configPath)) === digest(config) &&
				digest(read(join(root, "wrangler.jsonc"))) === digest(template),
			"Installation or config changed during review.",
		);
	}
	function save() {
		unchanged();
		const tmp = `${file}.${randomUUID()}`;
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(tmp, file);
		saved = digest(state);
	}
	const lock = join(local, "install.lock");
	writeFileSync(lock, JSON.stringify({ planId: install, pid: process.pid }), {
		flag: "wx",
		mode: 0o600,
	});
	try {
		unchanged();
		return await run({
			install,
			options,
			command,
			state,
			config,
			template,
			release,
			tool,
			save,
			unchanged,
			api: login(root, options.account, options.cf),
			verify: verifyInstall,
			active: checkWorker,
			build: (tag) => bundle(configPath, config, tag),
		});
	} finally {
		unlinkSync(lock);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const report = await main();
		if (process.argv.includes("--json")) console.log(JSON.stringify(report));
		else if (report.status === "help") console.log(help);
		else console.dir(report, { depth: null, colors: false });
	} catch (e) {
		const next =
			e instanceof InstallError
				? e.message
				: e.code === "EEXIST"
					? "Check the install lock. Never run concurrent deployments."
					: "Check local installation state and version metadata. After an interrupted change run verify before retrying.";
		if (process.argv.includes("--json")) console.log(JSON.stringify({ status: "failed", next }));
		else console.error(next);
		process.exitCode = 1;
	}
}

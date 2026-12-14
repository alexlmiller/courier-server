// SPDX-License-Identifier: AGPL-3.0-only
import { checkStorage, checkWorker, identity, inspect, inventory, paths } from "./cloudflare.mjs";
import { check, configuration, digest, operations } from "./plan.mjs";

export function describe(plan, live, ids) {
	const { steps, collisions } = inspect(plan, operations(plan), live, ids);
	const id = digest(plan).slice(0, 24);
	const t = plan.target;
	return {
		planId: id,
		status: collisions.length ? "blocked" : "ready",
		...plan,
		steps,
		collisions,
		prerequisites: [
			"Confirm Workers Paid, R2 billing and quotas in the Cloudflare dashboard.",
			"Confirm an independent Zero Trust login and recovery path.",
		],
		cost: "Workers Paid from USD 5/month per account plus usage. Budget for R2, Queues, DO replicas, optional sending and offsite copies. No imports in this plan. See docs/install.md.",
		approvals: [
			"resources, Access policies, Worker release and private hostname",
			...(t.publicClient ? ["explicit public protocol hostname"] : []),
			...(t.route ? ["separate exact-address routing cutover"] : []),
		],
		rollback:
			"Revert only the new routing rule and attached hostnames by the recorded IDs. Retain storage, keys, Access and the Worker until all in-flight mail is reconciled.",
		next: collisions.length
			? "Resolve collisions before applying."
			: "Review plan and costs, save the offline key file, confirm billing and approve this exact plan.",
	};
}

async function readBack(api, plan, ids) {
	const live = await inventory(api, plan.target);
	const { collisions } = inspect(plan, operations(plan), live, ids);
	check(!collisions.length, collisions.join(" "));
	if (ids.blobs) await checkStorage(api, plan);
	if (ids.worker) {
		const active = await checkWorker(api, plan, ids);
		check(
			active.version === ids.worker.version,
			"The deployed Worker version changed. Review before proceeding.",
		);
	}
	return live;
}

export async function probe(plan, request = fetch) {
	const t = plan.target;
	const browser = [
		["admin", "/admin/"],
		["webmail", "/webmail/"],
		["webmail-js", "/webmail/app.js"],
	];
	const tests = [
		...browser.map(([id, path]) => [id, path, t.host]),
		["discovery", "/.well-known/jmap", t.host],
		["dav", "/dav/", t.host],
		["agent", "/mcp", t.host],
		...(t.client
			? [
					["client", "/.well-known/jmap", t.client],
					...browser.map(([id, path]) => [`client-${id}`, path, t.client]),
				]
			: []),
	];
	const steps = [];
	for (const [id, path, host] of tests) {
		try {
			const response = await request(`https://${host}${path}`, {
				redirect: "manual",
				signal: AbortSignal.timeout(12000),
			});
			const status = response.status;
			const location = response.headers.get("location");
			const login =
				[302, 303, 307].includes(status) &&
				location &&
				new URL(location, `https://${host}`).origin === `https://${plan.team}`;
			const blocked = login || status === 403 || (id === "agent" && t.mcp && status === 401);
			const ok =
				host === t.client && t.publicClient
					? id === "client"
						? [401, 403, 404].includes(status)
						: status === 404
					: blocked;
			steps.push({ id: `edge.${id}`, status: ok ? "passed" : "failed", http: status });
		} catch {
			steps.push({
				id: `edge.${id}`,
				status: "failed",
				next: "Check DNS, certificate and Access application readiness.",
			});
		}
	}
	return steps;
}

export async function verify(plan, ids, api, request) {
	const live = await inventory(api, plan.target);
	const { collisions, steps } = inspect(plan, operations(plan), live, ids);
	const results = steps.map((s) => ({
		...s,
		status: s.status === "retain" ? "passed" : s.status === "conflict" ? "failed" : "pending",
	}));
	const add = (id, status, next) => results.push({ id, status, next });
	if (ids.blobs) {
		try {
			await checkStorage(api, plan);
			add("storage.private", "passed");
		} catch {
			add("storage.private", "failed", "Check R2 managed and custom domain settings.");
		}
	}
	if (ids.worker) {
		try {
			const active = await checkWorker(api, plan, ids);
			check(active.version === ids.worker.version, "Version changed");
			add("worker.release", "passed");
		} catch {
			add("worker.release", "failed", "Check version, secrets and public Worker URLs.");
		}
	}
	if (ids.origin && !collisions.length) results.push(...(await probe(plan, request)));
	add("owner", "manual", `Sign in at https://${plan.target.host}/admin/ and register a passkey.`);
	add(
		"webmail",
		"manual",
		`Sign in at https://${plan.target.host}/webmail/ with your passkey. Start a draft, wait for Saved and reopen it in Drafts without sending.`,
	);
	add(
		"backup",
		"manual",
		"Take a signed baseline checkpoint and rehearse a quarantined restore before bulk imports.",
	);
	add(
		"receipt",
		plan.target.route ? "manual" : "skipped",
		"With permission, confirm one external test arrives exactly once, including after queue retry.",
	);
	add(
		"sending",
		plan.target.send ? "manual" : "skipped",
		"Enable sending in admin after approval, then check delivery, DKIM and Sent.",
	);
	add(
		"credentials",
		plan.target.devices ? "manual" : "skipped",
		"Set the separate Access provisioning token in admin, then enroll and revoke one device.",
	);
	add(
		"google",
		"skipped",
		`Optional Google setup at https://${plan.target.host}/admin/server/#integrations (docs/google.md). Each member links their own accounts.`,
	);
	const failed = collisions.length || results.some((s) => s.status === "failed");
	return {
		status: failed ? "failed" : "pending",
		steps: results,
		collisions,
		next: failed
			? "Inspect failed checks before cutover."
			: "Complete each pending or manual check. No mail was sent.",
	};
}

export async function apply({ api, plan, ids, template, options, deploy, save, request }) {
	const t = plan.target;
	const id = digest(plan).slice(0, 24);
	check(
		options.approve === id,
		`Obtain operator approval for the displayed plan, then pass --approve ${id}.`,
	);
	check(
		!t.publicClient || options.publish === t.client,
		`Explicit public client hostname approval required with --publish ${t.client}`,
	);
	check(
		!options.cutover || (options.cutover === t.address && t.route && ids.origin),
		`Cutover requires a separately approved resume with --cutover ${t.address} after setup.`,
	);
	const endpoints = paths(t, plan.zone);
	// If Wrangler returned ambiguously, only resume an active version bound to
	// this plan and these resources. Never overwrite an unrecognized script.
	if (!ids.worker && ids.deployPending === digest(plan)) {
		const scripts = await api.list(endpoints.scripts);
		if (scripts.some((s) => s.id === t.instance)) {
			ids.worker = await checkWorker(api, plan, ids);
			delete ids.deployPending;
			await save(ids);
		}
	}
	await readBack(api, plan, ids);
	const completed = [];
	for (const op of operations(plan)) {
		if (ids[op.key]) continue;
		if (op.kind === "scripts" || op.kind === "domains" || op.kind === "rules")
			await readBack(api, plan, ids);
		if (op.kind === "rules") {
			if (!options.cutover) break;
			const checks = await probe(plan, request);
			check(
				checks.every((s) => s.status === "passed"),
				"Resolve edge verification failures before routing email.",
			);
		}
		if (op.kind === "scripts") {
			const cfg = configuration(template, plan, ids);
			ids.deployPending = digest(plan);
			await save(ids);
			await deploy(cfg);
			ids.worker = await checkWorker(api, plan, ids);
			delete ids.deployPending;
		} else {
			const row = await api.create(
				endpoints[op.kind],
				op.body(ids),
				op.kind === "domains" ? "PUT" : "POST",
			);
			ids[op.key] = identity(op, row);
		}
		await save(ids);
		completed.push({ id: op.key, status: "created", resource: ids[op.key].id });
	}
	await readBack(api, plan, ids);
	const waiting = t.route && !ids.mailbox;
	return {
		planId: id,
		status: waiting ? "pending" : "applied",
		steps: completed,
		version: ids.worker.version,
		next:
			"Run pnpm mail verify " +
			id +
			". Sign in at https://" +
			t.host +
			"/admin/ and register a passkey." +
			(waiting
				? " Verify backup and recovery. Get separate approval for resume --cutover " +
					t.address +
					"."
				: ""),
	};
}

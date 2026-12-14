// SPDX-License-Identifier: AGPL-3.0-only
// Operator endpoints for backup and restore (docs/run.md). Behind Cloudflare
// Access (src/admin/guard.ts), mounted on /admin/* in src/index.ts.
import { Hono } from "hono";
import type { RestoreOptions } from "../account/AccountDO";
import { accountStub, namedStub, objectName } from "../account/stub";
import { liveGrantIds } from "../mcp/oauth";

export const backupRoutes = new Hono<{ Bindings: Env }>();

const TARGET = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Epochs are base-36 times, with "r" appended when a restore lands in the same millisecond. */
const EPOCH = /^[0-9a-z]{1,16}$/;

function badTarget(env: Env, target: unknown): string | null {
	if (typeof target !== "string" || !TARGET.test(target))
		return "target must match [a-z0-9-]{1,40}";
	if (target === objectName(env)) return "target is the live object";
	return null;
}

/** Live and replica status. `?digest=1` adds per-table digests. */
backupRoutes.get("/admin/backup", async (c) => {
	const digest = c.req.query("digest") === "1";
	const name = c.req.query("object") ?? objectName(c.env);
	if (name !== objectName(c.env) && !TARGET.test(name))
		return c.json({ error: "object must match [a-z0-9-]{1,40}" }, 400);
	const live = await namedStub(c.env, name).backupStatus(digest);
	const replica = await namedStub(c.env, `replica:${name}`).backupStatus(digest);
	return c.json({ object: name, live, replica });
});

/** Shadow forwards that failed or were never confirmed, not yet resolved. */
backupRoutes.get("/admin/forwards", async (c) =>
	c.json(await accountStub(c.env).listForwardProblems()),
);

/** Marks one resolved after checking Gmail (or deciding it needn't be there). */
backupRoutes.post("/admin/forwards/:receiptId/resolve", async (c) => {
	const id = c.req.param("receiptId");
	if (!/^[0-9A-Z]{26}$/.test(id)) return c.json({ error: "not a receipt id" }, 400);
	return (await accountStub(c.env).resolveForward(id))
		? c.body(null, 204)
		: c.json({ error: "no open forward problem with that id" }, 404);
});

/** Re-enqueues a receipt that failed to ingest (alerted by the watchdog). */
backupRoutes.post("/admin/receipts/:receiptId/retry", async (c) => {
	const id = c.req.param("receiptId");
	if (!/^[0-9A-Z]{26}$/.test(id)) return c.json({ error: "not a receipt id" }, 400);
	return (await accountStub(c.env).retryReceipt(id))
		? c.body(null, 204)
		: c.json({ error: "no failed receipt with that id" }, 404);
});

/**
 * Accepted sends whose Sent copy job failed for good (alerted by the watchdog), a page at a time:
 * `?after=<next>` continues.
 */
backupRoutes.get("/admin/sentcopies", async (c) => {
	const after = c.req.query("after") ?? "";
	if (after && !/^s[0-9a-z]{1,40}$/i.test(after))
		return c.json({ error: "after must be a submission id" }, 400);
	return c.json(await accountStub(c.env).listSentCopyProblems(after));
});

/** Runs the Sent copy job again, or gives up on the copy (`discard`). */
backupRoutes.post("/admin/sentcopies/:submissionId/:action{retry|discard}", async (c) => {
	const id = c.req.param("submissionId");
	if (!/^s[0-9a-z]{1,40}$/i.test(id)) return c.json({ error: "not a submission id" }, 400);
	const action = c.req.param("action") as "retry" | "discard";
	return (await accountStub(c.env).resolveSentCopy(id, action))
		? c.body(null, 204)
		: c.json({ error: "no Sent copy problem with that id" }, 404);
});

/** Ships the journal now (and the first checkpoint of the epoch if missing). */
backupRoutes.post("/admin/backup", async (c) => c.json(await accountStub(c.env).backup()));

/** Forces a replica checkpoint now. */
backupRoutes.post("/admin/backup/checkpoint", async (c) => {
	const name = objectName(c.env);
	const { epoch } = await accountStub(c.env).backup();
	return c.json(await namedStub(c.env, `replica:${name}`).replicate(epoch, true));
});

/** Restores into a new quarantined object. Body: {target, epoch, upTo?, finalize?}. */
backupRoutes.post("/admin/restore", async (c) => {
	const body = (await c.req.json().catch(() => null)) as
		| (Partial<RestoreOptions> & { target?: string })
		| null;
	const err = badTarget(c.env, body?.target);
	if (err || typeof body?.epoch !== "string" || !EPOCH.test(body.epoch))
		return c.json({ error: err ?? "epoch must match [0-9a-z]{1,16}" }, 400);
	if (
		body.upTo !== undefined &&
		!(Number.isSafeInteger(Number(body.upTo)) && Number(body.upTo) >= 0)
	)
		return c.json({ error: "upTo must be a journal id" }, 400);
	const target = body.target as string;
	try {
		const report = await namedStub(c.env, target).restore({
			self: target,
			epoch: body.epoch,
			...(body.upTo !== undefined ? { upTo: Number(body.upTo) } : {}),
			...(body.finalize === false ? { finalize: false } : {}),
		});
		return c.json({ target, ...report });
	} catch (e) {
		return c.json({ error: (e as Error).message }, 409);
	}
});

/**
 * Fences the live object (new receipts are handed to the target), then ends quarantine on the
 * restored object. Then set ACCOUNT_OBJECT to it and deploy.
 */
backupRoutes.post("/admin/restore/:target/activate", async (c) => {
	const target = c.req.param("target");
	const err = badTarget(c.env, target);
	if (err) return c.json({ error: err }, 400);
	try {
		const next = namedStub(c.env, target);
		await next.checkActivatable();
		const { sending, handedOver = [] } = await accountStub(c.env).fence(target);
		// In transport on the fenced object when it was fenced: held in the target, with an
		// outcome only the old object records (`result`, null while still in transport there).
		// Reconcile before releasing them. `handedOver`: every submission not yet sent there, now
		// held in the target.
		return c.json({
			...(await next.activate(await liveGrantIds(c.env))),
			...(sending.length ? { inTransport: sending } : {}),
			...(handedOver.length ? { handedOver } : {}),
		});
	} catch (e) {
		return c.json({ error: (e as Error).message }, 409);
	}
});

/**
 * Rollback of a swap: fences the object this one handed over to, then makes this one live again
 * (docs/run.md).
 */
backupRoutes.post("/admin/restore/:object/unfence", async (c) => {
	const name = c.req.param("object");
	if (!TARGET.test(name)) return c.json({ error: "object must match [a-z0-9-]{1,40}" }, 400);
	try {
		const { sending, handedOver = [] } = await namedStub(c.env, name).unfence(name);
		// Sends the object rolled back from had in transport: only that object records their outcome.
		return c.json({
			object: name,
			live: true,
			...(sending.length ? { inTransport: sending } : {}),
			...(handedOver.length ? { handedOver } : {}),
		});
	} catch (e) {
		return c.json({ error: (e as Error).message }, 409);
	}
});

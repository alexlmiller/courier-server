// SPDX-License-Identifier: AGPL-3.0-only
// AuditEntry (docs/extensions/audit.md): one entry per MCP tool call by an agent.
import type { DataType, Store } from "../account/store";
import { newId } from "../util/ids";
import { changesFor } from "./changes";
import type { MailContext } from "./mail";
import { type Args, getIds, MethodError, pagedQuery, queryArgs } from "./protocol";

/**
 * Who is calling the AccountDO: the owner's account token, a mail client signed in with OAuth
 * (one grant per device), or an agent over MCP.
 */
type SharedAccess = {
	member?: string;
	access?: {
		personalOnly: boolean;
		members: string[];
		canPost: boolean;
		agentRole?: "read" | "draft" | "send";
	};
};
export type Actor = SharedAccess &
	(
		| { kind: "owner" }
		| {
				kind: "device";
				clientId: string;
				clientName: string;
				grantId?: string;
				sharedPush?: { accountId: string; epoch: number };
		  }
		| { kind: "agent"; clientId: string; clientName: string; tool: string; grantId?: string }
	);

export function actorId(actor: Actor): string {
	if (actor.kind === "agent" && actor.member) return "agent:" + actor.member + ":" + actor.clientId;
	return actor.kind === "owner"
		? actor.member
			? "member:" + actor.member
			: "owner"
		: `${actor.kind}:${actor.clientId}`;
}

/** Most changes listed on one entry. The rest are counted in `changesOmitted`. */
const MAX_LISTED_CHANGES = 500;

type AuditRow = {
	id: string;
	at: number;
	actor: string;
	client_name: string;
	tool: string;
	methods: string;
	changes: string;
	error: string | null;
};

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Writes the entry for one agent tool call, in its own transaction. */
export function recordAudit(
	store: Store,
	actor: Extract<Actor, { kind: "agent" }>,
	methods: string[],
	written: { type: DataType; id: string; op: string }[],
	error: string | null,
): string {
	const id = newId("a");
	const listed = written.slice(0, MAX_LISTED_CHANGES);
	store.tx(() => {
		store.run(
			"INSERT INTO x_audit (id, at, actor, client_name, tool, methods, changes, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			id,
			Date.now(),
			actorId(actor),
			actor.clientName,
			actor.tool,
			JSON.stringify(methods),
			JSON.stringify({ listed, omitted: written.length - listed.length }),
			error,
		);
		const seen = new Set<string>();
		for (const c of written) {
			const key = `${c.type}\u0000${c.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			store.run(
				"INSERT OR IGNORE INTO x_audit_object (audit_id, type, object_id) VALUES (?, ?, ?)",
				id,
				c.type,
				c.id,
			);
		}
		store.change("AuditEntry", id, "c");
	});
	return id;
}

function auditObject(row: AuditRow): Args {
	const changes = JSON.parse(row.changes) as { listed: Args[]; omitted: number };
	return {
		id: row.id,
		at: iso(row.at),
		actor: row.actor,
		clientName: row.client_name,
		tool: row.tool,
		methods: JSON.parse(row.methods),
		changes: changes.listed,
		changesOmitted: changes.omitted,
		error: row.error,
	};
}

export function auditGet(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	// The log is unbounded, so ids are required.
	const wanted = getIds(args, () => {
		throw new MethodError("requestTooLarge");
	});
	const list: Args[] = [];
	const notFound: string[] = [];
	for (const id of wanted) {
		const row = store.one<AuditRow>("SELECT * FROM x_audit WHERE id = ?", id);
		if (row) list.push(auditObject(row));
		else notFound.push(id);
	}
	return { accountId: store.accountId, state: store.state("AuditEntry"), list, notFound };
}

export function auditChanges(ctx: MailContext, args: Args): Args {
	return { accountId: ctx.store.accountId, ...changesFor(ctx.store, "AuditEntry", args) };
}

export function auditQuery(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const { filter, sort } = queryArgs(args, ["actor", "objectId", "after", "before"], ["at"]);
	for (const key of ["actor", "objectId", "after", "before"])
		if (key in filter && typeof filter[key] !== "string")
			throw new MethodError("invalidArguments", `filter.${key}`);
	const where: string[] = [];
	const params: string[] = [];
	let from = "x_audit a";
	if (typeof filter.objectId === "string") {
		from += " JOIN x_audit_object o ON o.audit_id = a.id";
		where.push("o.object_id = ?");
		params.push(filter.objectId);
	}
	if (typeof filter.actor === "string") {
		where.push("a.actor = ?");
		params.push(filter.actor);
	}
	for (const [key, op] of [
		["after", ">="],
		["before", "<"],
	] as const) {
		if (filter[key] === undefined) continue;
		const ms = Date.parse(String(filter[key]));
		if (Number.isNaN(ms)) throw new MethodError("invalidArguments", `filter.${key}`);
		where.push(`a.at ${op} ${ms}`);
	}
	// Newest first without a sort; a Comparator is ascending unless it says otherwise.
	const dir = sort ? (sort.isAscending ? "ASC" : "DESC") : "DESC";
	const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
	const page = pagedQuery(
		args,
		() => store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${from} ${cond}`, ...params)?.n ?? 0,
		(limit, offset) =>
			store
				.all<{ id: string }>(
					`SELECT a.id FROM ${from} ${cond} ORDER BY a.at ${dir}, a.id ${dir} LIMIT ? OFFSET ?`,
					...params,
					limit,
					offset,
				)
				.map((r) => r.id),
		1000,
		100,
	);
	return {
		accountId: store.accountId,
		queryState: store.state("AuditEntry"),
		canCalculateChanges: false,
		...page,
	};
}

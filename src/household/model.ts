// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

export const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const address = z.email().max(254).toLowerCase();
export const service = z.enum(["jmap", "caldav", "carddav"]);
export const secretKey = z.enum([
	"GOOGLE_OAUTH_CLIENT",
	"CF_ACCESS_PROVISION_TOKEN",
	"ALERT_WEBHOOK_URL",
	"ALERT_WEBHOOK_TOKEN",
	"PUSH_RELAY",
	"APNS_KEY",
	"APNS_TEAM_ID",
	"APNS_KEY_ID",
]);
// User-visible management controls. JMAP validation lives in account/config.ts and jmap/settings.ts.
export const preferences = {
	"server.splits": {
		help: "Ordered splits with rules, rollups and device presentation.",
		fallback: "Starter splits or saved lanes",
		direct: true,
	},
	"server.calendarAlertMinutes": {
		help: "Default lead time in minutes. Null turns alerts off.",
		fallback: "2",
		direct: true,
	},
	"server.calendarMuted": {
		help: "Calendar paths or slugs to mute.",
		fallback: "[]",
		direct: true,
	},
	"server.routingRules": {
		help: "Mail routing, including forwarding and disposal.",
		fallback: "[]",
		direct: false,
	},
	"server.triageAgents": {
		help: "Sorting permissions by agent key.",
		fallback: "{}",
		direct: false,
	},
	"server.sendAs": {
		help: "Addresses granted by a server admin, primary first.",
		fallback: "All assigned senders",
		direct: false,
	},
	"server.smtpRoutes": {
		help: "Map each From address to an SMTP server reference.",
		fallback: "Email binding",
		direct: false,
	},
	"server.apnsBundleIds": {
		help: "Allowed app bundle IDs.",
		fallback: "Installation default",
		direct: false,
	},
	"server.hostedProcessing": {
		help: "Allow hosted processing when configured.",
		fallback: "false",
		direct: false,
	},
	"triage.privateDomains": {
		help: "Domains to exclude from hosted processing.",
		fallback: "[]",
		direct: false,
	},
	"server.hybridSpam": {
		help: "Use the local hybrid spam filter on incoming mail. Turning it off keeps sender rules and Bayesian filtering.",
		fallback: "true",
		direct: false,
	},
	"spam.retentionDays": {
		help: "Days before deleting mail held only in Junk. Zero keeps it.",
		fallback: "30",
		direct: false,
	},
} as const;
export const preferenceKeys = Object.keys(preferences) as (keyof typeof preferences)[];
// Members can follow these links from My account. Only publish app invites and repo roots.
export const officialTestFlightInvite = "https://blackboxin.com/courier-testflight";
const appLinks = z.strictObject({
	testFlight: z
		.string()
		.max(160)
		.regex(/^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+$/)
		.or(z.literal(officialTestFlightInvite))
		.nullable(),
	source: z
		.string()
		.max(256)
		.regex(/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/)
		.nullable(),
});
const memberRoles = ["read", "organize", "send"] as const;
const inboxMember = z.strictObject({
	member: id,
	role: z.enum(memberRoles),
	create: z
		.strictObject({ address, login: address })
		.optional()
		.describe("Supply only for a new personal mailbox. Its ID is member. Sync Access separately."),
});
export type AppLinks = z.infer<typeof appLinks>;
export const action = z.discriminatedUnion("op", [
	z.strictObject({
		op: z.literal("setting"),
		key: z.enum(preferenceKeys),
		reset: z.boolean().optional(),
		valueJSON: z.string().max(65536).describe("JSON-encoded setting value"),
		state: z.string().max(100),
	}),
	z.strictObject({
		op: z.literal("account"),
		id,
		address,
		login: address.optional(),
	}),
	z.strictObject({
		op: z.literal("sharedInbox"),
		id,
		address,
		members: z
			.array(inboxMember)
			.min(1)
			.max(50)
			.refine(
				(entries) => new Set(entries.map((entry) => entry.member)).size === entries.length,
				"Choose each member only once.",
			),
	}),
	z.strictObject({
		op: z.literal("alias"),
		account: id,
		address,
		sendAs: z.boolean(),
		remove: z.boolean().optional(),
	}),
	z.strictObject({
		op: z.literal("share"),
		account: id,
		member: id,
		role: z.enum([...memberRoles, "remove"]),
	}),
	z.strictObject({
		op: z.literal("suspend"),
		account: id,
		suspended: z.boolean(),
	}),
	z.strictObject({
		op: z.literal("role"),
		account: id,
		role: z.enum(["admin", "member"]),
	}),
	z.strictObject({
		op: z.literal("access"),
		add: z.array(address),
		remove: z.array(address),
		revision: z.string().trim().min(1).max(256),
	}),
	z.strictObject({ op: z.literal("signOut") }),
	z.strictObject({ op: z.literal("apps"), links: appLinks }),
	z.strictObject({
		op: z.literal("routing"),
		catchAll: id.nullable(),
		plus: z.boolean(),
	}),
	z.strictObject({ op: z.literal("sending"), enabled: z.boolean() }),
	z.strictObject({
		op: z.literal("clients"),
		protocols: z.array(service).max(3),
	}),
	z.strictObject({
		op: z.literal("password"),
		name: z.string().trim().min(1).max(70),
		protocols: z.array(service).min(1).max(3),
	}),
	z.strictObject({ op: z.literal("revoke"), key: z.uuid() }),
	z.strictObject({
		op: z.literal("agentShare"),
		account: id,
		agent: z.string().regex(/^key:[a-zA-Z0-9_-]{1,128}$/),
		role: z.enum(["none", "read", "draft", "send"]),
		notes: z.boolean(),
	}),
	z.strictObject({
		op: z.literal("delegate"),
		agent: z.string().regex(/^key:[a-zA-Z0-9_-]{1,128}$/),
		role: z.enum(["member", "operator", "none"]),
	}),
	z.strictObject({
		op: z.literal("secret"),
		key: secretKey,
		remove: z.boolean(),
	}),
	z.strictObject({ op: z.literal("activate"), account: id, target: id }),
]);
export type Action = z.infer<typeof action>;
export type Protocol = z.infer<typeof service>;
export type MemberRole = (typeof memberRoles)[number];
export type Role = "owner" | MemberRole;
export type Mailbox = {
	revokedBefore?: number;
	id: string;
	address: string;
	login?: string | undefined;
	subject?: string | undefined;
	admin?: true;
	suspended: boolean;
	members: Record<string, Role>;
	object: string;
};
export type PublicBox = {
	id: string;
	address: string;
	role: Role;
	members?: string[];
};
export type AgentShare = {
	member: string;
	agent: string;
	account: string;
	role: "read" | "draft" | "send";
	notes: boolean;
};
export type Session = {
	revokedBefore?: number;
	agentShares?: AgentShare[];
	appLinks?: AppLinks;
	principal: string;
	operator: boolean;
	boxes: PublicBox[];
	version: number;
	device?: true;
	app?: { id: string; protocols: Protocol[] } | undefined;
	agent?: string | undefined;
	management?: "operator" | "member" | undefined;
};
export type Runtime = {
	revokedBefore?: number;
	id: string;
	object: string;
	version: number;
	active: boolean;
	shared: boolean;
	senders: string[];
	sending: boolean;
	secrets: Record<string, string>;
};
export type Change = {
	id: string;
	by: string;
	actor: string;
	version: number;
	action: Action;
	expires: number;
};
export type State = {
	/** A new share or suspension invalidates notification registrations from an earlier membership. */
	pushEpochs?: Record<string, number>;
	agentShares?: AgentShare[];
	appLinks?: AppLinks;
	owner: string;
	version: number;
	accounts: Record<string, Mailbox>;
	aliases: Record<string, { id: string; sendAs: boolean }>;
	catchAll: string | null;
	plus: boolean;
	sending: boolean;
	protocols: Protocol[];
	passwords: {
		id: string;
		hash: string;
		name: string;
		owner: string;
		protocols: Protocol[];
	}[];
	services: Record<string, { id: string; agent?: string }>;
	delegates: Record<string, "operator" | "member">;
	secrets: Record<string, string>;
	audit: {
		by: string;
		actor: string;
		op: Action["op"];
		at: number;
		cancelled?: true;
		version: number;
		account?: string;
		role?: "admin" | "member";
		detail?: string;
	}[];
};
export const household = (env: Env) => env.OPERATING_MODE === "household";
export const directory = (env: Env) => env.DIRECTORY.getByName(env.INSTANCE_ID);
export function actionScope(op: Action["op"]): "account" | "server" {
	return ["setting", "password", "revoke", "delegate", "agentShare"].includes(op)
		? "account"
		: "server";
}
export function available(session: Session, op: Action["op"]) {
	if (
		session.device ||
		session.app ||
		(session.agent && (op === "password" || op === "delegate" || op === "agentShare"))
	)
		return false;
	return actionScope(op) === "account" || session.operator;
}
export function activeLogins(accounts: Iterable<Pick<Mailbox, "login" | "suspended">>) {
	const logins: string[] = [];
	for (const account of accounts)
		if (account.login && !account.suspended) logins.push(account.login);
	return logins.sort();
}
export function accountRole(s: State, b: Mailbox) {
	if (b.id === s.owner) return "owner";
	if (!b.login) return "shared";
	return b.admin ? "admin" : "member";
}
export function box(state: State, id: string) {
	const b = Object.hasOwn(state.accounts, id) ? state.accounts[id] : undefined;
	if (!b) throw new Error("Unknown account");
	return b;
}
export function sessionFor(s: State, id: string): Session {
	const personal = box(s, id);
	if (personal.suspended || !personal.login) throw new Error("Account unavailable");
	const boxes: PublicBox[] = [{ id: personal.id, address: personal.address, role: "owner" }];
	for (const b of Object.values(s.accounts)) {
		const membership = Object.hasOwn(b.members, id) ? b.members[id] : undefined;
		if (!b.login && !b.suspended && membership)
			boxes.push({
				id: b.id,
				address: b.address,
				role: membership,
				members: Object.keys(b.members)
					.filter((member) => !box(s, member).suspended)
					.sort(),
			});
	}
	const role = accountRole(s, personal);
	return {
		principal: id,
		...(personal.revokedBefore !== undefined ? { revokedBefore: personal.revokedBefore } : {}),
		operator: role === "owner" || role === "admin",
		boxes,
		version: s.version,
	};
}
export function configured(env: Env) {
	return !!(
		env.INSTALL_OWNER &&
		env.INSTALL_KEY &&
		env.INSTANCE_ID &&
		env.ACCESS_TEAM_DOMAIN &&
		env.ACCESS_AUD &&
		env.ACCESS_ROOT_AUD &&
		env.BACKUP_HMAC_KEY
	);
}
export async function keyFor(key: string, label: string) {
	const encode = new TextEncoder();
	const k = await crypto.subtle.importKey(
		"raw",
		Uint8Array.from(atob(key), (x) => x.charCodeAt(0)),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", k, encode.encode(label)));
	return btoa(String.fromCharCode(...bytes));
}
export async function crypt(key: string, label: string, value: string, open = false) {
	const enc = new TextEncoder();
	const k = await crypto.subtle.importKey(
		"raw",
		Uint8Array.from(atob(key), (x) => x.charCodeAt(0)),
		{ name: "AES-GCM" },
		false,
		["encrypt", "decrypt"],
	);
	if (open) {
		const data = Uint8Array.from(atob(value), (x) => x.charCodeAt(0));
		return new TextDecoder().decode(
			await crypto.subtle.decrypt(
				{
					name: "AES-GCM",
					iv: data.slice(0, 12),
					additionalData: enc.encode(label),
				},
				k,
				data.slice(12),
			),
		);
	}
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: enc.encode(label) },
		k,
		enc.encode(value),
	);
	const parts = [btoa(String.fromCharCode(...iv))];
	const bytes = new Uint8Array(ciphertext);
	for (let i = 0; i < bytes.length; i += 3072)
		parts.push(btoa(String.fromCharCode(...bytes.slice(i, i + 3072))));
	return parts.join("");
}

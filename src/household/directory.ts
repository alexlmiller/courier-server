// SPDX-License-Identifier: AGPL-3.0-only

import { DurableObject } from "cloudflare:workers";
import { parseRelay } from "../push/envelope";
import { required } from "../util/required";
import {
	type Action,
	accountRole,
	action,
	actionScope,
	activeLogins,
	available,
	box,
	type Change,
	crypt,
	id,
	keyFor,
	type MemberRole,
	type Runtime,
	type Session,
	type State,
	sessionFor,
} from "./model";

function check(ok: unknown, message = "Operation refused"): asserts ok {
	if (!ok) throw new Error(message);
}
const email = (s: string) => s.trim().toLowerCase();

export class DirectoryDO extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY, data TEXT NOT NULL)",
		);
	}
	private load<T>(key: string): T | undefined {
		const row = this.ctx.storage.sql
			.exec<{ data: string }>("SELECT data FROM config WHERE id=?", key)
			.toArray()[0];
		return row ? JSON.parse(row.data) : undefined;
	}
	private put(key: string, data: unknown) {
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO config VALUES(?,?)",
			key,
			JSON.stringify(data),
		);
	}
	private state(): State {
		const old = this.load<State>("directory");
		if (old) return old;
		const owner = id.parse(this.env.ACCOUNT_ID);
		const address = email(this.env.ALLOWED_SENDERS.split(",")[0] ?? "");
		const login = email(this.env.INSTALL_OWNER);
		check(
			login.includes("@") &&
				address.endsWith(`@${this.env.PRIMARY_DOMAIN}`) &&
				this.env.INSTALL_KEY,
			"Incomplete bootstrap settings",
		);
		const state: State = {
			owner,
			version: 1,
			accounts: {
				[owner]: {
					id: owner,
					address,
					login,
					object: owner,
					members: {},
					suspended: false,
				},
			},
			aliases: { [address]: { id: owner, sendAs: true } },
			catchAll: null,
			plus: false,
			sending: false,
			protocols: [],
			passwords: [],
			delegates: {},
			services: {},
			secrets: {},
			audit: [],
		};
		this.put("directory", state);
		return state;
	}
	private key() {
		return required(this.env.INSTALL_KEY);
	}
	async human(who: string, subject: string): Promise<Session | null> {
		const s = this.state();
		const b = Object.values(s.accounts).find((a) => a.login === email(who));
		if (!subject || !b || b.suspended || (b.subject && b.subject !== subject)) return null;
		if (!b.subject) {
			b.subject = subject;
			s.version++;
			this.put("directory", s);
		}
		const session = sessionFor(s, b.id);
		if (s.appLinks) session.appLinks = s.appLinks;
		return session;
	}
	async service(who: string, isAgent: boolean): Promise<Session | null> {
		const s = this.state();
		const entry = Object.hasOwn(s.services, who) ? s.services[who] : undefined;
		if (!entry || !!entry.agent !== isAgent || box(s, entry.id).suspended) return null;
		const session = sessionFor(s, entry.id);
		if (entry.agent) {
			session.agent = entry.agent;
			session.agentShares = (s.agentShares ?? []).filter(
				(g) =>
					g.member === entry.id &&
					g.agent === entry.agent &&
					session.boxes.some((b) => b.id === g.account && b.role !== "owner"),
			);
			session.boxes = session.boxes.filter(
				(b) => b.role === "owner" || session.agentShares?.some((g) => g.account === b.id),
			);
			session.management = s.delegates[`${entry.id}:${entry.agent}`];
		} else session.device = true;
		session.operator = session.operator && session.management === "operator";
		return session;
	}
	async associate(who: string, account: string, agent?: string, generation?: number) {
		const s = this.state();
		// A suspension while provisioning must not let an old login add a new credential.
		check(sessionFor(s, account).revokedBefore === generation);
		check(who && who.length < 250 && !Object.hasOwn(s.services, who) && !(who in Object.prototype));
		s.services[who] = agent ? { id: account, agent } : { id: account };
		this.put("directory", s);
	}
	async forgetDevice(who: string, account: string) {
		const s = this.state();
		const entry = Object.hasOwn(s.services, who) ? s.services[who] : undefined;
		if (!entry || entry.id !== account || entry.agent) return;
		delete s.services[who];
		this.put("directory", s);
	}
	async forgetAgent(account: string, agent: string) {
		const s = this.state();
		const entries = Object.entries(s.services).filter(
			([, e]) => e.id === account && e.agent === agent,
		);
		if (
			!entries.length &&
			!s.delegates[`${account}:${agent}`] &&
			!s.agentShares?.some((g) => g.member === account && g.agent === agent)
		)
			return;
		for (const [key] of entries) delete s.services[key];
		delete s.delegates[`${account}:${agent}`];
		s.agentShares = (s.agentShares ?? []).filter((g) => g.member !== account || g.agent !== agent);
		s.version++;
		this.put("directory", s);
	}
	async authenticate(token: string, client: boolean, username = ""): Promise<Session | null> {
		if (!token.startsWith("courier-") || token.length > 140) return null;
		const hash = await keyFor(this.key(), `app:${token}`);
		const s = this.state();
		const p = s.passwords.find((row) => row.hash === hash);
		if (!p || box(s, p.owner).suspended) return null;
		if (
			username &&
			username !== p.owner &&
			username !== box(s, p.owner).address &&
			(!Object.hasOwn(s.aliases, username) || s.aliases[username]?.id !== p.owner)
		)
			return null;
		const protocols = p.protocols.filter((k) => !client || s.protocols.includes(k));
		return {
			...sessionFor(s, p.owner),
			operator: false,
			app: { id: p.id, protocols },
		};
	}
	async resolve(recipient: string): Promise<string | null> {
		const s = this.state();
		const to = email(recipient);
		if (!to.endsWith(`@${this.env.PRIMARY_DOMAIN}`)) return null;
		const exact = s.aliases[to] ?? (s.plus ? s.aliases[to.replace(/\+[^@]+@/, "@")] : null);
		const name = exact?.id ?? s.catchAll;
		return name && !box(s, name).suspended ? name : null;
	}
	async authorizedSender(account: string, actor: string) {
		const s = this.state();
		const b = box(s, account);
		if (b.login || b.suspended || !s.sending) return false;
		if (actor.startsWith("agent:")) {
			return !!s.agentShares?.some(
				(g) =>
					g.account === account &&
					g.role === "send" &&
					actor === `agent:${g.member}:${g.agent}` &&
					b.members[g.member] === "send" &&
					!box(s, g.member).suspended &&
					Object.values(s.services).some((e) => e.id === g.member && e.agent === g.agent),
			);
		}
		if (!actor.startsWith("member:")) return false;
		const member = actor.slice(7);
		return b.members[member] === "send" && !box(s, member).suspended;
	}
	async suspendedMembers() {
		return Object.values(this.state().accounts)
			.filter((b) => b.login && b.suspended && b.revokedBefore)
			.map((b) => b.id);
	}
	async active() {
		return Object.values(this.state().accounts)
			.filter((a) => !a.suspended)
			.map((x) => x.id);
	}
	private sharedMember(s: State, account: string, id: string) {
		const shared = box(s, account);
		if (shared.login || shared.suspended || !Object.hasOwn(shared.members, id)) return null;
		const person = box(s, id);
		if (!person.login || person.suspended) return null;
		return {
			id,
			object: person.object,
			epoch: s.pushEpochs?.[`${account}:${id}`] ?? 0,
		};
	}
	async sharedAlertMembers(account: string) {
		const s = this.state();
		return Object.keys(box(s, account).members).flatMap(
			(id) => this.sharedMember(s, account, id) ?? [],
		);
	}
	// Delivery rechecks just this member without returning the entire household again.
	async sharedAlertMember(account: string, id: string) {
		return this.sharedMember(this.state(), account, id);
	}
	async runtime(name: string): Promise<Runtime> {
		const s = this.state();
		const b = box(s, name);
		const secrets: Record<string, string> = {};
		for (const [k, v] of Object.entries(s.secrets))
			secrets[k] = await crypt(this.key(), `${this.env.INSTANCE_ID}:${k}`, v, true);
		return {
			id: b.id,
			object: b.object,
			version: s.version,
			active: !b.suspended,
			...(b.revokedBefore !== undefined ? { revokedBefore: b.revokedBefore } : {}),
			shared: !b.login,
			senders: Object.entries(s.aliases)
				.filter(([, a]) => a.id === name && a.sendAs)
				.map(([a]) => a),
			sending: s.sending && !b.suspended,
			secrets,
		};
	}
	private personnel(session: Session, s: State) {
		check(!session.app && !session.device);
		const person = sessionFor(s, session.principal);
		if (session.agent) {
			const role = s.delegates[`${session.principal}:${session.agent}`];
			check(
				role && role === session.management && (role !== "operator" || person.operator),
				"No settings grant for this key",
			);
			person.operator = role === "operator";
			person.agent = session.agent;
			person.management = role;
		}
		return person;
	}
	async overview(session: Session) {
		const s = this.state(),
			p = this.personnel(session, s);
		return {
			...p,
			...(p.operator
				? {
						accounts: Object.values(s.accounts).map((b) => {
							const { subject, admin, ...row } = b;
							return { ...row, role: accountRole(s, b) };
						}),
						appLinks: s.appLinks ?? { testFlight: null, source: null },
						aliases: s.aliases,
						protocols: s.protocols,
						catchAll: s.catchAll,
						plus: s.plus,
						sending: s.sending,
						secrets: Object.keys(s.secrets),
						audit: s.audit.filter((entry) => actionScope(entry.op) === "server"),
						clientOrigin: this.env.CLIENT_ORIGIN,
						clientMode: this.env.CLIENT_ACCESS_AUD ? "warp" : "public",
					}
				: {}),
			passwords: s.passwords
				.filter((x) => x.owner === p.principal)
				.map(({ hash, ...rest }) => rest),
			agentShares: (s.agentShares ?? []).filter(
				(g) => g.member === p.principal && (!p.agent || p.agent === g.agent),
			),
			delegates: Object.fromEntries(
				Object.entries(s.delegates)
					.filter(([k]) => k.startsWith(`${p.principal}:`))
					.map(([k, v]) => [k.slice(p.principal.length + 1), v]),
			),
			pending: this.pending(s, p.principal).filter(
				(c) => (!p.agent || c.actor === p.agent) && available(p, c.action.op),
			),
		};
	}
	private pending(s: State, name: string) {
		const plans = this.load<Change[]>("plans") ?? [];
		return plans.filter((p) => p.by === name && p.version === s.version && p.expires > Date.now());
	}
	async plan(session: Session, input: unknown, version: number) {
		const s = this.state(),
			p = this.personnel(session, s);
		check(s.version === version, "Settings changed. Refresh first.");
		const op = action.parse(input);
		check(available(p, op.op));
		const change: Change = {
			id: crypto.randomUUID(),
			by: p.principal,
			actor: session.agent ?? "browser",
			version: s.version,
			action: op,
			expires: Date.now() + 300000,
		};
		this.mutate(structuredClone(s), change);
		const plans = (this.load<Change[]>("plans") ?? []).filter(
			(c) => c.expires > Date.now() && c.version === s.version,
		);
		check(plans.length < 100, "Too many pending requests");
		this.put("plans", [...plans, change]);
		return change;
	}
	private createAccount(s: State, account: string, address: string, login?: string) {
		check(!(account in s.accounts) && !s.aliases[address], "Account or address already exists");
		check(address.endsWith(`@${this.env.PRIMARY_DOMAIN}`), "Use the configured mail domain");
		check(
			!login || !Object.values(s.accounts).some((a) => a.login === login),
			"Login already in use",
		);
		s.accounts[account] = {
			id: account,
			address,
			login,
			object: account,
			members: {},
			suspended: false,
		};
		s.aliases[address] = { id: account, sendAs: true };
	}
	private setShare(s: State, account: string, member: string, role: MemberRole | "remove") {
		const b = box(s, account);
		check(!b.login && box(s, member).login, "Only personal accounts can join shared inboxes");
		if (b.members[member] !== role)
			s.agentShares = (s.agentShares ?? []).filter(
				(g) => g.account !== account || g.member !== member,
			);
		const key = `${account}:${member}`;
		s.pushEpochs ??= {};
		const epochs = s.pushEpochs;
		if (role === "remove") {
			delete b.members[member];
			delete epochs[key];
		} else {
			if (!Object.hasOwn(b.members, member)) epochs[key] = s.version + 1;
			b.members[member] = role;
		}
	}
	private mutate(s: State, c: Change) {
		const op = c.action;
		const person = sessionFor(s, c.by);
		check(available(person, op.op));
		switch (op.op) {
			case "account":
				this.createAccount(s, op.id, op.address, op.login);
				break;
			case "sharedInbox":
				// All rows belong to the same reviewed change. Only apply persists the new state.
				this.createAccount(s, op.id, op.address);
				for (const { member, role, create } of op.members) {
					if (create) this.createAccount(s, member, create.address, create.login);
					check(!box(s, member).suspended, "Choose another active personal account.");
					this.setShare(s, op.id, member, role);
				}
				break;
			case "alias": {
				const b = box(s, op.account);
				check(
					op.address !== b.address && op.address.endsWith(`@${this.env.PRIMARY_DOMAIN}`),
					"Invalid alias",
				);
				const existing = s.aliases[op.address];
				check(!existing || existing.id === b.id, "Address already assigned");
				if (op.remove) delete s.aliases[op.address];
				else s.aliases[op.address] = { id: b.id, sendAs: op.sendAs };
				break;
			}
			case "share":
				this.setShare(s, op.account, op.member, op.role);
				break;
			case "routing":
				if (op.catchAll) box(s, op.catchAll);
				s.plus = op.plus;
				s.catchAll = op.catchAll;
				break;
			case "apps":
				s.appLinks = op.links;
				break;
			case "role": {
				const target = box(s, op.account);
				check(
					target.login && !target.suspended && target.id !== s.owner && target.id !== c.by,
					"Choose another active personal account. The owner is always an admin.",
				);
				check(accountRole(s, target) !== op.role, "Settings changed. Refresh first.");
				if (op.role === "admin") target.admin = true;
				else {
					delete target.admin;
					for (const [key, role] of Object.entries(s.delegates))
						if (key.startsWith(`${target.id}:`) && role === "operator") delete s.delegates[key];
				}
				break;
			}
			case "access": {
				const active = new Set(activeLogins(Object.values(s.accounts)));
				const delta = [...op.add, ...op.remove];
				check(
					delta.length &&
						new Set(delta).size === delta.length &&
						op.add.every((login) => active.has(login)) &&
						op.remove.every((login) => !active.has(login)),
					"Operation refused. Refresh the Access comparison.",
				);
				break;
			}
			case "suspend": {
				check(
					op.account !== s.owner && op.account !== c.by,
					"Cannot suspend the owner or yourself",
				);
				const target = box(s, op.account);
				target.suspended = op.suspended;
				if (op.suspended) {
					target.revokedBefore = Math.max(Date.now(), (target.revokedBefore ?? 0) + 1);
					s.pushEpochs ??= {};
					for (const b of Object.values(s.accounts)) {
						for (const member of Object.keys(b.members)) {
							if (b.id === target.id || member === target.id)
								s.pushEpochs[`${b.id}:${member}`] = s.version + 1;
						}
					}
					delete target.admin;
					s.agentShares = (s.agentShares ?? []).filter(
						(g) => g.member !== target.id && g.account !== target.id,
					);
					s.passwords = s.passwords.filter((p) => p.owner !== op.account);
					for (const [key, v] of Object.entries(s.services))
						if (v.id === op.account) delete s.services[key];
					for (const key of Object.keys(s.delegates))
						if (key.startsWith(`${target.id}:`)) delete s.delegates[key];
				}
				break;
			}
			case "sending":
				s.sending = op.enabled;
				break;
			case "clients":
				check(
					!op.protocols.length || this.env.CLIENT_ORIGIN,
					"Install a separate client hostname first",
				);
				s.protocols = op.protocols;
				break;
			case "password":
				check(
					s.passwords.filter((p) => p.owner === c.by).length < 30,
					"Revoke an unused password first",
				);
				break;
			case "revoke":
				s.passwords = s.passwords.filter((p) => p.id !== op.key || p.owner !== c.by);
				break;
			case "secret":
				if (op.remove) delete s.secrets[op.key];
				break;
			case "agentShare": {
				check(
					c.actor === "browser" &&
						Object.values(s.services).some((e) => e.id === c.by && e.agent === op.agent),
					"Choose one of your agent keys",
				);
				const b = box(s, op.account);
				const role = b.members[c.by];
				check(!b.login && !b.suspended && role, "Choose an active shared inbox");
				const grants = (s.agentShares ?? []).filter(
					(g) => g.member !== c.by || g.agent !== op.agent || g.account !== op.account,
				);
				if (op.role !== "none") {
					check(
						op.role === "read" || role === "send" || (role === "organize" && op.role === "draft"),
						"Agent access exceeds your mailbox permissions",
					);
					grants.push({
						member: c.by,
						agent: op.agent,
						account: op.account,
						role: op.role,
						notes: op.notes,
					});
				}
				s.agentShares = grants;
				break;
			}
			case "delegate": {
				check(op.role !== "operator" || person.operator);
				check(
					Object.values(s.services).some((x) => x.agent === op.agent && x.id === c.by),
					"Choose one of your agent keys",
				);
				const k = `${c.by}:${op.agent}`;
				if (op.role === "none") delete s.delegates[k];
				else s.delegates[k] = op.role;
				break;
			}
			case "activate":
				check(box(s, op.account).object !== op.target);
				break;
		}
	}
	async lookup(person: string, changeId: string) {
		const s = this.state();
		const plan = this.pending(s, person).find((c) => c.id === changeId);
		check(plan, "Plan expired or changed");
		const actor = sessionFor(s, person);
		if (plan.actor !== "browser") {
			actor.agent = plan.actor;
			actor.management = s.delegates[`${person}:${plan.actor}`];
		}
		check(available(this.personnel(actor, s), plan.action.op));
		return plan;
	}
	async apply(person: string, changeId: string, secret?: string) {
		const c = await this.lookup(person, changeId);
		const op = c.action;
		let password: string | undefined, hash: string | undefined, sealed: string | undefined;
		if (op.op === "password") {
			password = `courier-${crypto.randomUUID()}${crypto.randomUUID()}`;
			hash = await keyFor(this.key(), `app:${password}`);
		}
		if (op.op === "secret" && !op.remove) {
			check(secret && secret.length < 16384, "A value is required");
			if (op.key === "PUSH_RELAY") {
				const pair = parseRelay(secret);
				check(pair, "Use the publisher’s HTTPS /v1/alerts URL and installation token.");
				secret = JSON.stringify(pair);
			}
			if (op.key === "GOOGLE_OAUTH_CLIENT") {
				const parsed = JSON.parse(secret);
				const cfg = parsed.web ?? parsed;
				check(
					typeof (cfg.clientId ?? cfg.client_id) === "string" &&
						typeof (cfg.clientSecret ?? cfg.client_secret) === "string",
					"Expected Google Web client JSON",
				);
				if (cfg.redirect_uris)
					check(
						cfg.redirect_uris.includes(
							`${new URL(this.env.PUBLIC_ORIGIN).origin}/admin/google/callback`,
						),
						"Redirect URL missing",
					);
				secret = JSON.stringify({
					clientId: cfg.clientId ?? cfg.client_id,
					clientSecret: cfg.clientSecret ?? cfg.client_secret,
				});
			}
			sealed = await crypt(this.key(), `${this.env.INSTANCE_ID}:${op.key}`, secret);
		}
		const s = this.state();
		check(
			s.version === c.version && c.expires > Date.now() && !this.load("switch"),
			"Stale or pending change",
		);
		this.mutate(s, c);
		if (op.op === "password" && hash)
			s.passwords.push({
				id: c.id,
				name: op.name,
				owner: person,
				protocols: op.protocols,
				hash,
			});
		if (op.op === "secret" && sealed) s.secrets[op.key] = sealed;
		if (op.op === "activate") this.put("switch", c);
		s.version++;
		const detail = auditDetail(op);
		s.audit = [
			{
				by: c.by,
				actor: c.actor,
				op: op.op,
				at: Date.now(),
				version: s.version,
				...(op.op === "role" ? { account: op.account, role: op.role } : {}),
				...(detail ? { detail } : {}),
			},
			...s.audit,
		].slice(0, 100);
		this.put("directory", s);
		const suspended =
			op.op === "suspend" && op.suspended
				? { id: op.account, object: box(s, op.account).object }
				: undefined;
		return { version: s.version, password, change: c, suspended };
	}
	async transition() {
		return this.load<Change & { abortBy?: string }>("switch") ?? null;
	}
	// Record the confirmed direction before touching either writer. A crash
	// during cancellation must never turn Resume back into an activation.
	async cancelling(change: string, by: string) {
		const c = this.load<Change & { abortBy?: string }>("switch");
		check(c && c.id === change && c.action.op === "activate" && !c.abortBy);
		check(sessionFor(this.state(), by).operator);
		this.put("switch", { ...c, abortBy: by });
	}
	async cancelled(change: string) {
		const c = this.load<Change & { abortBy?: string }>("switch");
		check(c && c.id === change && c.action.op === "activate" && c.abortBy);
		const s = this.state();
		s.version++;
		s.audit.unshift({
			by: c.abortBy,
			actor: "browser",
			op: "activate",
			cancelled: true,
			at: Date.now(),
			version: s.version,
			detail: `${c.action.account} → ${c.action.target}`,
		});
		s.audit = s.audit.slice(0, 100);
		this.put("directory", s);
		this.ctx.storage.sql.exec("DELETE FROM config WHERE id='switch'");
	}
	async switched(change: string) {
		const c = this.load<Change>("switch");
		check(c && c.id === change && c.action.op === "activate");
		const s = this.state();
		box(s, c.action.account).object = c.action.target;
		s.version++;
		this.put("directory", s);
		this.ctx.storage.sql.exec("DELETE FROM config WHERE id='switch'");
	}
	async backup() {
		const s = this.state();
		const key = `directory/${this.env.INSTANCE_ID}/${s.version}.json`;
		const data = await crypt(
			this.key(),
			key,
			JSON.stringify({
				...s,
				passwords: [],
				services: {},
				delegates: {},
				agentShares: [],
			}),
		);
		await this.env.BLOBS.put(key, data, { onlyIf: { etagDoesNotMatch: "*" } });
		return key;
	}
}

function auditDetail(op: Action): string | undefined {
	switch (op.op) {
		case "account":
			return `${op.id} (${op.address})`;
		case "sharedInbox":
			return `${op.id} (${op.address}, ${op.members.length} ${op.members.length === 1 ? "member" : "members"})`;
		case "alias":
			return `${op.remove ? "removed " : ""}${op.address} → ${op.account}${!op.remove && op.sendAs ? " (send-as)" : ""}`;
		case "share":
			return `${op.member} ${op.role === "remove" ? "removed from" : `as ${op.role} on`} ${op.account}`;
		case "suspend":
			return `${op.suspended ? "suspended" : "restored"} ${op.account}`;
		case "role":
			return `${op.account} → ${op.role}`;
		case "access":
			return [
				op.add.length ? `+${op.add.join(", ")}` : "",
				op.remove.length ? `-${op.remove.join(", ")}` : "",
			]
				.filter(Boolean)
				.join(" · ");
		case "routing":
			return `plus=${op.plus ? "on" : "off"}, catch-all=${op.catchAll ?? "off"}`;
		case "sending":
			return op.enabled ? "enabled" : "disabled";
		case "clients":
			return op.protocols.length ? op.protocols.join(", ") : "disabled";
		case "apps":
			return (
				[op.links.testFlight ? "TestFlight" : "", op.links.source ? "source" : ""]
					.filter(Boolean)
					.join(", ") || "cleared"
			);
		case "secret":
			return `${op.remove ? "removed" : "updated"} ${op.key}`;
		case "activate":
			return `${op.account} → ${op.target}`;
		case "signOut":
			return "all MCP sessions";
		case "password":
			return `${op.name} (${op.protocols.join(", ")})`;
		case "revoke":
			return `app password ${op.key.slice(0, 8)}`;
		case "agentShare":
			return `${op.agent} ${op.role} on ${op.account}`;
		case "delegate":
			return `${op.agent} → ${op.role}`;
		case "setting":
			return `${op.key}${op.reset ? " (reset)" : ""}`;
	}
}

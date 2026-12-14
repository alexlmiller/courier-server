// SPDX-License-Identifier: AGPL-3.0-only
// Offline only. Share the Worker's authenticated decryption, identifiers and
// protocol schemas. Never pass validation errors with input data to the CLI.
import { z } from "zod";
import { action, crypt, id, secretKey, service } from "../../src/household/model.ts";

const address = z
	.email()
	.max(254)
	.refine((s) => s === s.toLowerCase());
const version = z.int().positive();
const account = z.strictObject({
	id,
	object: id,
	address,
	login: address.optional(),
	subject: z.string().min(1).optional(),
	admin: z.literal(true).optional(),
	suspended: z.boolean(),
	revokedBefore: version.optional(),
	members: z.record(id, z.enum(["read", "organize", "send"])),
});
const schema = z.strictObject({
	version,
	owner: id,
	accounts: z.record(id, account),
	aliases: z.record(address, z.strictObject({ id, sendAs: z.boolean() })),
	catchAll: id.nullable(),
	plus: z.boolean(),
	sending: z.boolean(),
	protocols: z.array(service).max(3),
	appLinks: z.unknown().optional(),
	pushEpochs: z.record(z.string(), version).optional(),
	secrets: z.partialRecord(secretKey, z.string().min(1)),
	passwords: z.tuple([]),
	services: z.strictObject({}),
	delegates: z.strictObject({}),
	agentShares: z.tuple([]).optional(),
	audit: z
		.array(
			z.strictObject({
				by: id,
				actor: z.string(),
				op: z.enum(action.options.map((o) => o.shape.op.value)),
				at: version,
				version,
				account: id.optional(),
				role: z.enum(["admin", "member"]).optional(),
				cancelled: z.literal(true).optional(),
			}),
		)
		.max(100),
});

function requireValid(ok) {
	if (!ok) throw new Error("Invalid directory snapshot");
}
export async function verifyDirectory(reference, sealed, key) {
	const match = /^directory\/([a-z][a-z0-9-]{0,31})\/([1-9][0-9]*)\.json$/.exec(reference);
	requireValid(match);
	const [, instance, n] = match;
	const s = schema.parse(JSON.parse(await crypt(key, reference, sealed.trim(), true)));
	requireValid(s.version === Number(n));
	const get = (name) => (Object.hasOwn(s.accounts, name) ? s.accounts[name] : null);
	const owner = get(s.owner);
	requireValid(owner?.login && !owner.suspended);
	const domain = owner.address.slice(owner.address.lastIndexOf("@"));
	const logins = new Set();
	let memberships = 0;
	for (const [name, b] of Object.entries(s.accounts)) {
		const primary = s.aliases[b.address];
		requireValid(b.id === name && primary?.id === name && primary.sendAs);
		if (b.login) {
			requireValid(
				!logins.has(b.login) && !Object.keys(b.members).length && !(b.admin && b.suspended),
			);
			logins.add(b.login);
		} else {
			requireValid(!b.admin && !b.subject);
			for (const member of Object.keys(b.members)) {
				requireValid(get(member)?.login);
				memberships++;
			}
		}
	}
	for (const [email, alias] of Object.entries(s.aliases))
		requireValid(email.endsWith(domain) && get(alias.id));
	requireValid(s.catchAll === null || get(s.catchAll));
	for (const [pair, epoch] of Object.entries(s.pushEpochs ?? {})) {
		const [box, member] = pair.split(":");
		requireValid(
			pair === box + ":" + member &&
				get(box) &&
				Object.hasOwn(get(box).members, member) &&
				epoch <= s.version,
		);
	}
	if (s.appLinks) action.parse({ op: "apps", links: s.appLinks });
	for (const [name, value] of Object.entries(s.secrets))
		requireValid(await crypt(key, instance + ":" + name, value, true));
	const count = Object.keys(s.accounts).length;
	return {
		metadata: s,
		counts: {
			version: s.version,
			personal: logins.size,
			shared: count - logins.size,
			memberships,
			aliases: Object.keys(s.aliases).length - count,
			credentials: Object.keys(s.secrets).length,
		},
	};
}

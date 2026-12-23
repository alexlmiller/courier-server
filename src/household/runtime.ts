// SPDX-License-Identifier: AGPL-3.0-only
import { trackingKey } from "../tracking";
import { directory, household, keyFor, type Runtime, type Session } from "./model";

// All storage paths, including checkpoint listings, use logical account IDs.
// Restore targets and replicas see the same namespace as the active writer.
export function bucketFor(bucket: R2Bucket, id: string): R2Bucket {
	const prefix = `accounts/${id}/`;
	function relative<T extends R2Object | null>(o: T): T {
		if (!o) return o;
		if (!o.key.startsWith(prefix)) throw new Error("Unexpected bucket prefix");
		return new Proxy(o, {
			get: (obj, k) => {
				if (k === "key") return obj.key.slice(prefix.length);
				const value = Reflect.get(obj, k, obj);
				return typeof value === "function" ? value.bind(obj) : value;
			},
		}) as T;
	}
	return {
		head: (k: string) => bucket.head(prefix + k).then(relative),
		get: (k: string, opts?: R2GetOptions) => bucket.get(prefix + k, opts).then(relative),
		put: (k: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) =>
			bucket.put(prefix + k, value, options).then(relative),
		delete: (key: string | string[]) =>
			bucket.delete(Array.isArray(key) ? key.map((k) => prefix + k) : prefix + key),
		async list(opts: R2ListOptions = {}) {
			const page = await bucket.list({
				...opts,
				prefix: prefix + (opts.prefix ?? ""),
				...(opts.startAfter ? { startAfter: prefix + opts.startAfter } : {}),
			});
			return {
				...page,
				objects: page.objects.map(relative),
				delimitedPrefixes: page.delimitedPrefixes.map((x) => x.slice(prefix.length)),
			};
		},
	} as R2Bucket;
}
export async function scope(base: Env, r: Runtime): Promise<Env> {
	const material = base.INSTALL_KEY;
	if (!material) throw new Error("Missing installation key");
	const label = `${base.INSTANCE_ID}:${r.id}:`;
	const [smtp, google, feed, backup, tracking] = await Promise.all([
		keyFor(material, `${label}smtp`),
		keyFor(material, `${label}google`),
		keyFor(material, `${label}feed`),
		keyFor(material, `${label}backup:${base.BACKUP_HMAC_KEY}`),
		trackingKey(base, r.id),
	]);
	const env = Object.assign({}, base, r.secrets, {
		ACCOUNT_ID: r.id,
		ACCOUNT_OBJECT: r.object,
		ALLOWED_SENDERS: r.senders.join(","),
		BLOBS: bucketFor(base.BLOBS, r.id),
		JMAP_TOKEN: "",
		TRACKING_HMAC_KEY: tracking,
		ALLOWED_ACCOUNT: r.id,
		MAIL_SMTP_KEY: smtp,
		// A legacy single-user refresh token must never be inherited by another mailbox.
		GOOGLE_CALENDAR_OAUTH: "",
		GOOGLE_TOKEN_KEY: google,
		FEED_URL_KEY: feed,
		BACKUP_HMAC_KEY: backup,
		SEND_ENABLED: String(r.sending),
		SHADOW_FORWARD_TO: "",
	});
	return env;
}
export async function mailbox(base: Env, id: string, session?: Session) {
	if (!household(base)) return base;
	const r = await directory(base).runtime(id);
	if (!r.active) throw new Error("Account suspended");
	const env = await scope(base, r);
	if (session) env.HOUSEHOLD = session;
	return env;
}
export async function delivery(base: Env, to: string) {
	if (!household(base)) return base;
	const id = await directory(base).resolve(to);
	return id ? mailbox(base, id) : null;
}

// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../account/store";
import { fanOut, type SharedAlert } from "./alert";
import type { ApnsConfig, ApnsTarget } from "./apns";
import { recipientKey } from "./envelope";
import { levelAllows } from "./policy";

/** Called on the personal account after the directory has confirmed membership.
 * Even a restored device must have a live grant and use encrypted delivery. */
export function notifySharedDevices(
	store: Store,
	cfg: ApnsConfig,
	mailbox: string,
	epoch: number,
	message: SharedAlert,
	fetcher?: typeof fetch,
) {
	const devices = store
		.all<{ id: string; data: string }>(
			`SELECT id, data FROM x_object
			 WHERE type = 'SharedPushDevice' AND json_extract(data, '$.mailbox') = ?
			 AND json_extract(data, '$.membership') = ?
			 AND json_extract(data, '$.grantId') NOT IN (SELECT grant_id FROM revoked_grant)`,
			mailbox,
			epoch,
		)
		.map((r) => ({
			id: r.id,
			...(JSON.parse(r.data) as ApnsTarget & { alertLevel: string; grantId: string }),
		}))
		.filter(
			(d) =>
				d.grantId &&
				d.grantId !== "owner" &&
				d.publicKey &&
				recipientKey.test(d.publicKey) &&
				(d.route === "relay" || d.route === "direct") &&
				levelAllows(d.alertLevel, message.kind),
		);
	return fanOut(
		store,
		cfg,
		devices,
		message.payload,
		message.collapseId,
		fetcher,
		"SharedPushDevice",
	);
}

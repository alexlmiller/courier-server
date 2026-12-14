// SPDX-License-Identifier: AGPL-3.0-only
// Build once per mailbox and window. Keep addresses, thread IDs and counts inside the study.
export function senderHistory(previous, messages, cutoff) {
	const correspondents = new Set();
	for (const m of messages) {
		if (!m.sent || m.time >= cutoff) continue;
		for (const address of m.recipients ?? []) correspondents.add(address.trim().toLowerCase());
	}
	const senders = new Map();
	for (const m of previous) {
		if (m.time >= cutoff || m.signals.authenticated !== 1) continue;
		const address = m.sender.trim().toLowerCase();
		let prior = senders.get(address);
		if (!prior) {
			prior = { good: new Set(), bad: new Set(), star: false, kept: false };
			senders.set(address, prior);
		}
		if (m.junk) prior.bad.add(m.thread);
		else {
			prior.good.add(m.thread);
			prior.star ||= !!m.star;
			prior.kept ||= !m.trash;
		}
	}

	return (x) => {
		const address = x.sender.trim().toLowerCase();
		const authenticated = x.signals.authenticated === 1;
		const prior = authenticated && senders.get(address);
		const sent = authenticated && correspondents.has(address);
		const contact = authenticated && x.contact === true;
		const clean = !!prior && prior.good.size > 0 && !prior.bad.size;
		const repeatedJunk = !!prior && prior.bad.size >= 2 && !prior.good.size && !sent && !contact;
		const protect =
			sent || contact || (clean && (prior.star || (prior.good.size >= 2 && prior.kept)));
		return { sent, contact, clean, repeatedJunk, protect };
	};
}

// SPDX-License-Identifier: AGPL-3.0-only
// Two approximate membership tests, 2.25 MiB total. A collision can put a domain
// in a more popular bucket. These buckets are features only, never an allowlist.
function bloom(bits) {
	const bytes = new Uint8Array(1 << (bits - 3));
	const mask = (1 << bits) - 1;
	return (domain, add = false) => {
		let a = 2166136261,
			b = 5381;
		for (let i = 0; i < domain.length; i++) {
			const c = domain.charCodeAt(i);
			a = Math.imul(a ^ c, 16777619);
			b = Math.imul(b, 33) ^ c;
		}
		a = Math.imul(a ^ (a >>> 16), 0x45d9f3b);
		b = Math.imul(b ^ (b >>> 16), 0x119de1f3) | 1;
		for (let j = 0; j < 8; j++) {
			const idx = (a + j * b) & mask;
			const bit = 1 << (idx & 7);
			if (add) bytes[idx >>> 3] |= bit;
			else if (!(bytes[idx >>> 3] & bit)) return false;
		}
		return true;
	};
}

export async function readRanks(lines) {
	const top = bloom(21),
		million = bloom(24);
	let last = 0;
	for await (const line of lines) {
		const match = /^([1-9]\d{0,6}),([a-z0-9_.-]{1,253})$/i.exec(line);
		if (!match || Number(match[1]) <= last || Number(match[1]) > 1000000)
			throw new Error("Invalid domain ranking");
		last = Number(match[1]);
		const domain = match[2].toLowerCase();
		if (last <= 100000) top(domain, true);
		million(domain, true);
	}
	if (!last) throw new Error("Empty domain ranking");
	return (domain) => (top(domain) ? 2 : million(domain) ? 1 : 0);
}

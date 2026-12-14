// SPDX-License-Identifier: AGPL-3.0-only
// Synchronous, incremental SHA-256 (FIPS 180-4). WebCrypto only digests asynchronously, and an
// await between pages would let other requests write while a digest reads (tableDigest()).

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
	private h = new Uint32Array([
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	]);
	private buf = new Uint8Array(64);
	private used = 0;
	private bytes = 0;
	private w = new Uint32Array(64);

	update(data: Uint8Array): this {
		this.bytes += data.length;
		let i = 0;
		while (i < data.length) {
			const n = Math.min(64 - this.used, data.length - i);
			this.buf.set(data.subarray(i, i + n), this.used);
			this.used += n;
			i += n;
			if (this.used === 64) {
				this.block();
				this.used = 0;
			}
		}
		return this;
	}

	hex(): string {
		const bits = this.bytes * 8;
		this.update(new Uint8Array([0x80]));
		while (this.used !== 56) this.update(new Uint8Array([0]));
		const len = new Uint8Array(8);
		const view = new DataView(len.buffer);
		view.setUint32(0, Math.floor(bits / 2 ** 32));
		view.setUint32(4, bits >>> 0);
		this.update(len);
		return [...this.h].map((x) => x.toString(16).padStart(8, "0")).join("");
	}

	private block(): void {
		const w = this.w;
		const b = this.buf;
		for (let t = 0; t < 16; t++)
			w[t] =
				((b[t * 4] as number) << 24) |
				((b[t * 4 + 1] as number) << 16) |
				((b[t * 4 + 2] as number) << 8) |
				(b[t * 4 + 3] as number);
		for (let t = 16; t < 64; t++) {
			const x = w[t - 15] as number;
			const y = w[t - 2] as number;
			const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
			const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
			w[t] = ((w[t - 16] as number) + s0 + (w[t - 7] as number) + s1) | 0;
		}
		const hh = this.h;
		let a = hh[0] as number;
		let bb = hh[1] as number;
		let c = hh[2] as number;
		let d = hh[3] as number;
		let e = hh[4] as number;
		let f = hh[5] as number;
		let g = hh[6] as number;
		let h = hh[7] as number;
		for (let t = 0; t < 64; t++) {
			const e1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + e1 + ch + (K[t] as number) + (w[t] as number)) | 0;
			const a0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & bb) ^ (a & c) ^ (bb & c);
			const t2 = (a0 + maj) | 0;
			h = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = bb;
			bb = a;
			a = (t1 + t2) | 0;
		}
		const out = [a, bb, c, d, e, f, g, h] as number[];
		for (let i = 0; i < 8; i++) this.h[i] = ((this.h[i] as number) + (out[i] as number)) | 0;
	}
}

// SPDX-License-Identifier: AGPL-3.0-only
import { required } from "../util/required";

// Fixed QR version 10-L, byte mode, mask 0. Every installer hostname fits, including
// a 253-character domain. Only the installation's HTTPS origin goes into the symbol.
function multiply(a: number, b: number) {
	let product = 0;
	for (; b; b >>= 1) {
		if (b & 1) product ^= a;
		a = (a << 1) ^ (a & 128 ? 0x11d : 0);
	}
	return product;
}

function codewords(data: Uint8Array) {
	// Four blocks, each protected by 18 Reed-Solomon check bytes.
	let generator = [1];
	for (let n = 0, root = 1; n < 18; n++, root = multiply(root, 2)) {
		const previous = generator;
		generator = [...previous, 0].map((value, i) => value ^ multiply(previous[i - 1] ?? 0, root));
	}
	const blocks = [data.slice(0, 68), data.slice(68, 136), data.slice(136, 205), data.slice(205)];
	const parity = blocks.map((block) => {
		const bytes = [...block, ...Array(18).fill(0)] as number[];
		for (let i = 0; i < block.length; i++) {
			const first = required(bytes[i]);
			for (let j = 0; j < generator.length; j++) {
				bytes[i + j] = required(bytes[i + j]) ^ multiply(first, required(generator[j]));
			}
		}
		return bytes.slice(block.length);
	});
	const stream: number[] = [];
	for (const rows of [blocks, parity]) {
		for (let i = 0; i < required(rows[rows.length - 1]).length; i++) {
			for (const row of rows) if (i < row.length) stream.push(required(row[i]));
		}
	}
	return stream;
}

export function serverQR(origin: string) {
	if (!/^https:\/\/[a-z0-9.-]+$/.test(origin) || origin.length > 271) return null;
	// Mode, 16-bit byte count, ASCII bytes, four-bit terminator and alternating pads.
	const data = new Uint8Array(274);
	data[0] = 0x40;
	data[1] = origin.length >> 4;
	data[2] = origin.length << 4;
	for (let i = 0; i < origin.length; i++) {
		const byte = origin.charCodeAt(i);
		data[i + 2] = required(data[i + 2]) | (byte >> 4);
		data[i + 3] = byte << 4;
	}
	for (let i = origin.length + 3, pad = 0xec; i < data.length; i++, pad ^= 0xfd) data[i] = pad;
	const stream = codewords(data);
	const size = 57;
	const cells = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
	function put(x: number, y: number, dark: boolean) {
		if (x >= 0 && x < size && y >= 0 && y < size) required(cells[y])[x] = Number(dark);
	}
	for (let i = 0; i < size; i++) {
		put(i, 6, i % 2 === 0);
		put(6, i, i % 2 === 0);
	}
	function target(x: number, y: number, radius: number) {
		for (let i = -radius; i <= radius; i++) {
			for (let j = -radius; j <= radius; j++) {
				const d = Math.max(Math.abs(i), Math.abs(j));
				put(x + i, y + j, radius === 4 ? d !== 2 && d !== 4 : d !== 1);
			}
		}
	}
	target(3, 3, 4);
	target(53, 3, 4);
	target(3, 53, 4);
	for (const x of [6, 28, 50]) {
		for (const y of [6, 28, 50])
			if (x === 28 || y === 28 || (x === 50 && y === 50)) target(x, y, 2);
	}
	// Format L/0 and version 10, including BCH check bits, each repeated twice.
	for (let i = 0; i < 15; i++) {
		const bit = Boolean((0x77c4 >> i) & 1);
		if (i < 8) put(8, i < 6 ? i : i + 1, bit);
		else put(i === 8 ? 7 : 14 - i, 8, bit);
		if (i < 8) put(56 - i, 8, bit);
		else put(8, 42 + i, bit);
	}
	put(8, 49, true);
	for (let i = 0; i < 18; i++) {
		const bit = Boolean((0x0a4d3 >> i) & 1);
		const a = 46 + (i % 3),
			b = Math.floor(i / 3);
		put(a, b, bit);
		put(b, a, bit);
	}
	let offset = 0;
	let up = true;
	for (let column = 56; column > 0; column -= 2) {
		const right = column <= 6 ? column - 1 : column;
		for (let row = 0; row < size; row++) {
			const y = up ? 56 - row : row;
			for (const x of [right, right - 1]) {
				if (required(cells[y])[x] !== -1) continue;
				const bit = (required(stream[offset >> 3]) >> (7 - (offset % 8))) & 1;
				put(x, y, Boolean(bit) !== ((x + y) % 2 === 0));
				offset++;
			}
		}
		up = !up;
	}
	let path = "";
	for (const [y, row] of cells.entries()) {
		for (const [x, on] of row.entries()) if (on) path += `M${x} ${y}h1v1h-1z`;
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 65 65" shape-rendering="crispEdges"><rect x="-4" y="-4" width="65" height="65" fill="white"/><path fill="black" d="${path}"/></svg>`;
}

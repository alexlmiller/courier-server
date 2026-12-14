// SPDX-License-Identifier: AGPL-3.0-only
// Bound the scan before normalizing. Keep combining marks in words, and use
// overlapping pairs in scripts that commonly omit spaces between words.
export function* mailWords(value: string, collapseNumbers = false): Generator<string> {
	const text = value.slice(0, 2000).normalize("NFC").toLowerCase();
	const words = collapseNumbers ? text.replace(/\p{N}+/gu, "#") : text.replaceAll("#", " ");
	const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
	for (const [word] of words.matchAll(/[\p{L}\p{N}\p{M}#]+/gu)) {
		if (!eastAsian.test(word)) {
			yield word;
			continue;
		}
		const chars = Array.from(word);
		if (chars.length === 1) yield word;
		for (let i = 1; i < chars.length; i++) yield chars.slice(i - 1, i + 1).join("");
	}
}

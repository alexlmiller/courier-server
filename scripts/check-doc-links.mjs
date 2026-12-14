// Fails when a Markdown file has a relative link to a missing file or heading anchor.
// Anchors follow GitHub's heading slugs. External links are not fetched.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const skip = new Set(["node_modules", ".git", ".wrangler", ".courier", "target"]);

function markdownFiles(dir) {
	return readdirSync(dir).flatMap((name) => {
		if (skip.has(name)) return [];
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return markdownFiles(path);
		return name.endsWith(".md") ? [path] : [];
	});
}

const slugCache = new Map();
function slugs(file) {
	if (!slugCache.has(file)) {
		const seen = new Map();
		const result = new Set();
		// GitHub keeps inline code text in a heading's slug; only fenced blocks hold no headings.
		const text = readFileSync(file, "utf8").replace(/^```[\s\S]*?^```/gm, "");
		for (const [, heading] of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
			const base = heading
				.trim()
				.toLowerCase()
				.replace(/[^\p{L}\p{N}\s_-]/gu, "")
				.replace(/\s/g, "-");
			const count = seen.get(base) ?? 0;
			seen.set(base, count + 1);
			result.add(count ? `${base}-${count}` : base);
		}
		slugCache.set(file, result);
	}
	return slugCache.get(file);
}

const errors = [];
for (const file of markdownFiles(root)) {
	const text = readFileSync(file, "utf8");
	const scan = text.replace(/^```[\s\S]*?^```/gm, (block) => block.replace(/[^\n]/g, " "));
	for (const match of scan.matchAll(/\]\(([^)\s]+)\)/g)) {
		const target = match[1];
		if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
		const [path, anchor] = target.split("#");
		const dest = path ? resolve(dirname(file), path) : file;
		const line = scan.slice(0, match.index).split("\n").length;
		const where = `${relative(root, file)}:${line}`;
		if (!existsSync(dest)) {
			errors.push(`${where}: missing ${target}`);
		} else if (anchor && dest.endsWith(".md") && !slugs(dest).has(anchor)) {
			errors.push(`${where}: no heading for #${anchor} in ${relative(root, dest)}`);
		}
	}
}

if (errors.length) {
	console.error(errors.join("\n"));
	process.exit(1);
}
console.log("Doc links OK");

// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";

// Local Node runner for the Worker's extensionless TypeScript and WASM imports.
registerHooks({
	resolve(spec, ctx, next) {
		if (spec.startsWith(".") && ctx.parentURL) {
			for (const suffix of [".ts", "/index.ts"]) {
				const file = new URL(spec + suffix, ctx.parentURL);
				if (existsSync(file)) return { url: file.href, shortCircuit: true };
			}
		}
		return next(spec, ctx);
	},
	load(url, ctx, next) {
		if (url.endsWith(".wasm"))
			return {
				format: "module",
				shortCircuit: true,
				source:
					"import {readFileSync} from 'node:fs'; export default new WebAssembly.Module(readFileSync(new URL(import.meta.url)))",
			};
		return next(url, ctx);
	},
});

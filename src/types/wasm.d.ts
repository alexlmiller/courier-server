declare module "*.wasm" {
	const module: WebAssembly.Module;
	export default module;
}

declare module "*/gen/mailcore.js" {
	export function initSync(options: { module: WebAssembly.Module }): WebAssembly.Exports;
	export function __mc_reset(): void;
}

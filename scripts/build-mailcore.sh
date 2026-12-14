#!/usr/bin/env bash
# Builds mailcore to wasm32 and regenerates src/mailcore/gen/. Needs Rust (see
# mailcore/rust-toolchain.toml) and wasm-bindgen-cli at the version in mailcore/Cargo.lock.
set -euo pipefail
cd "$(dirname "$0")/.."
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$PWD=/src --remap-path-prefix=$HOME=/builder"
(cd mailcore && cargo build --release --target wasm32-unknown-unknown --locked)
wasm-bindgen --no-typescript --target web --out-dir src/mailcore/gen --out-name mailcore \
  mailcore/target/wasm32-unknown-unknown/release/mailcore.wasm
# wasm-bindgen caches the instance at module level and initSync returns it, so a trapped instance
# would be reused forever. __mc_reset drops it; src/mailcore/index.ts calls it after a trap.
grep -q '^let wasmModule, wasmInstance, wasm;$' src/mailcore/gen/mailcore.js
cat >> src/mailcore/gen/mailcore.js <<'EOF'
export function __mc_reset() {
    wasm = undefined; wasmModule = undefined; wasmInstance = undefined;
    cachedUint8ArrayMemory0 = null; __wbg_init_promise = undefined;
}
EOF
scripts/mailcore-source-hash.sh > src/mailcore/gen/SOURCE_HASH

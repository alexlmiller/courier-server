#!/usr/bin/env bash
# Hash of the mailcore sources that produced src/mailcore/gen/. CI fails when it is stale.
set -euo pipefail
cd "$(dirname "$0")/.."
find mailcore/Cargo.toml mailcore/Cargo.lock mailcore/rust-toolchain.toml mailcore/src -type f \
  | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1

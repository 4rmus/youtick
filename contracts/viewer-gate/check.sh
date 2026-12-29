#!/usr/bin/env bash
# Native capacity tests and a deterministic, dependency-free testnet WASM.
set -euo pipefail
cd "$(dirname "$0")/../.."
output="${1:?Choose a new output directory}"
mkdir "$output"
rustfmt +1.97.1 --edition 2021 --check contracts/viewer-gate/verifier.rs
rustc +1.97.1 --edition=2021 --test -D warnings contracts/viewer-gate/history.rs -o "$output/history-test"
"$output/history-test"
rustc +1.97.1 --edition=2021 --test -D warnings contracts/viewer-gate/registry.rs -o "$output/registry-test"
"$output/registry-test"
rustc +1.97.1 --edition=2021 --crate-type=cdylib --target wasm32-unknown-unknown \
  -D warnings -C opt-level=s -C panic=abort -C strip=symbols --remap-path-prefix="$HOME=/home/lab" \
  contracts/viewer-gate/verifier.rs -o "$output/viewer-gate.wasm"
node --input-type=module - "$output/viewer-gate.wasm" <<'NODE'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const bytes = readFileSync(process.argv[2]);
const module = new WebAssembly.Module(bytes);
const methods = WebAssembly.Module.exports(module).filter(e => e.kind === 'function').map(e => e.name);
assert.deepEqual(methods.sort(), ['init', 'recover', 'rotate_verifier']);
assert.ok(bytes.length <= 18_000);
console.log(JSON.stringify({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }));
NODE

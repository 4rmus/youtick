#!/usr/bin/env bash
# Build the pinned lab's protocol-89 meter for this account in a fresh directory.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
lab="$(node --input-type=module -e 'import {pinnedLab} from "./apps/web/scripts/viewer-recovery/lab.mjs";
  console.log(pinnedLab(process.argv[1]))' "${YOUTICK_RECOVERY_LAB:?Set the pinned lab directory}")"
work="$(mktemp -d "${TMPDIR:-/tmp}/viewer-gate.XXXXXXXX")"
trap 'node -e "require(\"node:fs\").rmSync(process.argv[1], {recursive:true})" "$work"' EXIT
bash contracts/viewer-gate/check.sh "$work/out"
mv "$work/out/viewer-gate.wasm" "$work/out/bls.wasm"
mkdir -p "$work/vm/src"
cp "$lab/vm/Cargo.toml" "$lab/vm/Cargo.lock" "$work/vm/"
sed -e 's/yt-salt-261227\.testnet/yt-viewer-v3.testnet/g' -e 's/s.len() <= 4096/s.len() <= 4608/' "$lab/vm/src/main.rs" > "$work/vm/src/main.rs"
cargo +1.97.1 build --offline --locked --manifest-path "$work/vm/Cargo.toml" --target-dir "$work/target" --quiet
cp "$work/target/debug/lab-meter" "$work/out/meter"
bash contracts/viewer-gate/build-prover.sh "$work/producer"
cp "$work/producer/prover" "$work/out/prover"
cd "$work"
env -i PATH="$PATH" RAYON_NUM_THREADS=1 node "$root/contracts/viewer-gate/rehearse.mjs" "$lab"

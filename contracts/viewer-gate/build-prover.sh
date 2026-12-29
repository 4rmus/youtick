#!/usr/bin/env bash
# Build in an empty, private directory. Reuse the lab's exact module graph.
set -euo pipefail
cd "$(dirname "$0")/../.."
lab="$(node --input-type=module -e 'import {pinnedLab} from "./apps/web/scripts/viewer-recovery/lab.mjs";
  console.log(pinnedLab(process.argv[1]))' "${YOUTICK_RECOVERY_LAB:?Set the pinned lab directory}")"
dest="${1:?Choose a new output directory}"
mkdir "$dest"
git -C "$lab" archive HEAD go.mod go.sum proof/{circuit,main,material,wire}.go | tar -xf - -C "$dest"
cp contracts/viewer-gate/bits256{,_test}.go "$dest/proof/"
patch -s -d "$dest" -p1 < contracts/viewer-gate/prover.patch
cd "$dest"
export GOTOOLCHAIN=local CGO_ENABLED=0 GOPROXY=off
go mod verify
go test -mod=readonly -count=1 ./proof
case "${2:-native}" in
  native) ;;
  linux-amd64) export GOOS=linux GOARCH=amd64 ;;
  *) echo 'Expected native or linux-amd64' >&2; exit 2 ;;
esac
go build -mod=readonly -trimpath -o prover ./proof

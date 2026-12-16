#!/bin/sh
set -eu
native_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/xingzhou-protocol.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT HUP INT TERM
(
    cd "$native_dir/engine-go"
    go build -trimpath -o "$scratch/xingzhou-engine" ./cmd/engine
)
XINGZHOU_ENGINE_BIN="$scratch/xingzhou-engine" python3 "$native_dir/verification/test_protocol.py"

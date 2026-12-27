#!/usr/bin/env bash
# Linux CI and release validation. Keep each shard's output together, and
# report both results even if one fails. Local `bun run test` stays serial.
set -eu
cd "$(dirname "$0")/.."
log=$(mktemp)
trap 'rm -f "$log"' EXIT
bun run test --shard=1/2 >"$log" 2>&1 &
first=$!
status=0
bun run test --shard=2/2 || status=1
wait "$first" || status=1
cat "$log"
exit "$status"

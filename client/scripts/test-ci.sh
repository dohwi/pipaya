#!/usr/bin/env bash
# Linux CI and release validation. Stream failures from both shards and wait
# for both results even when one fails. Local `bun run test` stays serial.
set -eu
cd "$(dirname "$0")/.."
bun run test --shard=1/2 --only-failures &
first=$!
status=0
bun run test --shard=2/2 --only-failures || status=1
wait "$first" || status=1
exit "$status"

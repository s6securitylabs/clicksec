#!/usr/bin/env bash
set -euo pipefail

probe_dir="$(dirname "$0")/gatewayprobe"
scratch="$(mktemp -d /tmp/clicksec-p8-gateway.XXXXXX)"
trap 'rm -rf "${scratch}"' EXIT

export GOCACHE="${scratch}/build-cache"

test "$(go version | awk '{print $3}')" = "go1.25.0"
go -C "${probe_dir}" test -count=1 -mod=readonly ./...

echo "PASS pinned file_storage factory and OpAMP custom-capability interfaces compile"
echo "PASS atomic switch, monotonic pre-fanout sequence, neutral hold, receipts and restart recovery"
echo "PASS deterministic before-switch/during-switch/after-durable-receipt crash windows"

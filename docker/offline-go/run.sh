#!/bin/sh
set -eu

if [ "${OFFLINE_GO:-0}" = 1 ]; then
  # A fresh cache for this stage, not the host's extracted source/ziphashes.
  go_workspace=${GOPATH:-/go}
  export GOMODCACHE="$go_workspace/verified-offline-modules"
  export GOCACHE="$go_workspace/verified-offline-build"
  export GOPROXY=file:///offline-go/modules
  export GOTOOLCHAIN=local
  export GONOSUMDB='' GOPRIVATE='' GONOPROXY=''
  # Keep the standard public key. Missing authenticated records fail locally;
  # there is no remote checksum endpoint or proxy fallback in offline mode.
  export GOSUMDB='sum.golang.org http://127.0.0.1:9'
  mkdir -p "$GOMODCACHE/cache/download"
  if [ -d /offline-go/sumdb ]; then
    cp -R /offline-go/sumdb "$GOMODCACHE/cache/download/"
  fi
fi
exec "$@"

#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
export CLICKSEC_LAKE_LIFECYCLE=1
exec "${repo_root}/scripts/clicksec/lake-firehose-proof.sh" "$@"

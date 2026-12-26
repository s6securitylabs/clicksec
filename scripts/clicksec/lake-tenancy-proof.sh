#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
run_id="${1:-}"
[[ "${run_id}" =~ ^[a-z0-9][a-z0-9_-]{2,24}$ ]] || {
    echo "BLOCKED invalid bounded run id" >&2
    exit 2
}

output="$("${repo_root}/scripts/clicksec/lake-firehose-proof.sh" "${run_id}")"
grep -F 'mappedRows=4 encrypted=AES256' <<<"${output}" >/dev/null
grep -F 'externalReader=PASS readerMutation=BLOCKED' <<<"${output}" >/dev/null
grep -F 'foreignKafka=BLOCKED foreignCatalog=BLOCKED foreignObject=BLOCKED foreignQuery=BLOCKED foreignOutput=BLOCKED' <<<"${output}" >/dev/null
grep -F 'cleanupResources=0' <<<"${output}" >/dev/null

printf '%s\n' "${output}"
echo "PASS layers=auth,kafka,catalog,object,query,output foreignTeam=BLOCKED encrypted=AES256 externalReader=PASS readerMutation=BLOCKED"

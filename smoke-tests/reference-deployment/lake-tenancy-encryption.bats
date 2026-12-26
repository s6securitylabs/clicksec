#!/usr/bin/env bats

setup_suite() {
    :
}

setup_file() {
    export CLICKSEC_LAKE_RUN_ID="${CLICKSEC_LAKE_RUN_ID:-p08p05-tenant}"
}

@test "lake tenancy: versioned layout and read-only API remain server-owned" {
    run rg -n "objectPrefix|catalog|sql" packages/api/src/lake/archiveQuery.ts
    [ "${status}" -eq 0 ]
    run rg -n "objectPrefix|catalog|sql" packages/api/src/lake/__tests__/layout.test.ts
    [ "${status}" -eq 0 ]
    run rg -U -n "case 'reader':\n[[:space:]]+return new Set\(\['read'\]\)" packages/api/src/lake/accessPolicy.ts
    [ "${status}" -eq 0 ]
}

@test "lake tenancy: live catalog objects query encryption and external reader are bounded" {
    [ "${CLICKSEC_LAKE_RUN_ID}" = "${CLICKSEC_LAKE_RUN_ID//[^a-zA-Z0-9_-]/}" ]
    run scripts/clicksec/lake-tenancy-proof.sh "${CLICKSEC_LAKE_RUN_ID}"
    if [ "${status}" -ne 0 ]; then
        echo "${output}" >&3
    fi
    [ "${status}" -eq 0 ]
    [[ "${output}" == *"layers=auth,kafka,catalog,object,query,output"* ]]
    [[ "${output}" == *"foreignTeam=BLOCKED"* ]]
    [[ "${output}" == *"encrypted=AES256"* ]]
    [[ "${output}" == *"externalReader=PASS"* ]]
    [[ "${output}" == *"readerMutation=BLOCKED"* ]]
    [[ "${output}" == *"cleanupResources=0"* ]]
}

@test "lake tenancy: open reader and signal support contracts are explicit" {
    run rg -q '^## Read-only credential contract' docs/clicksec/lake-open-reader.md
    [ "${status}" -eq 0 ]
    run rg -q '^| Logs' docs/clicksec/lake-signal-support.md
    [ "${status}" -eq 0 ]
    run rg -q '^| Traces' docs/clicksec/lake-signal-support.md
    [ "${status}" -eq 0 ]
    run rg -q '^| Metrics' docs/clicksec/lake-signal-support.md
    [ "${status}" -eq 0 ]
}

#!/usr/bin/env bats

setup_suite() {
    :
}

setup_file() {
    export CLICKSEC_LAKE_RUN_ID="${CLICKSEC_LAKE_RUN_ID:-p08p04-small}"
}

@test "small archive: bounded immutable cohort exports reads and repeat-restores" {
    [ "${CLICKSEC_LAKE_RUN_ID}" = "${CLICKSEC_LAKE_RUN_ID//[^a-zA-Z0-9_-]/}" ]
    run scripts/clicksec/lake-small-profile-proof.sh "${CLICKSEC_LAKE_RUN_ID}"
    if [ "${status}" -ne 0 ]; then
        echo "${output}" >&3
    fi
    [ "${status}" -eq 0 ]
    [[ "${output}" == *"dependency=clickhouse-required"* ]]
    [[ "${output}" == *"selected=4 exported=4 read=4 restored=4"* ]]
    [[ "${output}" == *"cohortInvariant=PASS"* ]]
    [[ "${output}" == *"partialUpload=BLOCKED"* ]]
    [[ "${output}" == *"postCloseWrite=BLOCKED"* ]]
    [[ "${output}" == *"clickhouseUnavailable=BLOCKED"* ]]
    [[ "${output}" == *"cleanupResources=0"* ]]
}

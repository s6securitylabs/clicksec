#!/usr/bin/env bats

setup_file() {
    export CLICKSEC_LAKE_RUN_ID="${CLICKSEC_LAKE_RUN_ID:-p08p08-replay}"
    export CLICKSEC_REPLAY_DESTINATION="${CLICKSEC_REPLAY_DESTINATION:-clickhouse}"
}

@test "lake replay: proof is Linux amd64 bounded and preserves exact identity" {
    run test -x scripts/clicksec/lake-replay-proof.sh
    [ "${status}" -eq 0 ]
    run rg -n 'Linux/x86_64|8388608|clicksec.event-id.v1|toExclusive|max-messages' scripts/clicksec/lake-replay-proof.sh
    [ "${status}" -eq 0 ]
    run rg -ni 'flink' scripts/clicksec/lake-replay-proof.sh packages/api/src/lifecycle/adapters
    [ "${status}" -eq 1 ]
}

@test "lake replay: all bounded horizons reconcile with destination-specific truth" {
    [ "${CLICKSEC_LAKE_RUN_ID}" = "${CLICKSEC_LAKE_RUN_ID//[^a-zA-Z0-9_-]/}" ]
    run scripts/clicksec/lake-replay-proof.sh "${CLICKSEC_LAKE_RUN_ID}" "${CLICKSEC_REPLAY_DESTINATION}"
    if [ "${status}" -ne 0 ]; then
        echo "${output}" >&3
    fi
    [ "${status}" -eq 0 ]
    [[ "${output}" == *"shortRange=PASS longSnapshot=PASS smallManifest=PASS"* ]]
    [[ "${output}" == *"identityPreserved=PASS foreignOutput=BLOCKED replacementIdentity=BLOCKED"* ]]
    [[ "${output}" == *"overlap=controlled lostAck=looked-up restart=receipt-resumed partial=truthful"* ]]
    [[ "${output}" == *"finalReconciliation=matched"* ]]
    if [ "${CLICKSEC_REPLAY_DESTINATION}" = "clickhouse" ]; then
        [[ "${output}" == *"destination=clickhouse physicalDuplicates=observed logicalExact=PASS"* ]]
    else
        [[ "${output}" == *"destination=admitted-external duplicates=observed lookup=stable otherKinds=unknown"* ]]
    fi
    [[ "${output}" == *"cleanupResources=0"* ]]
}

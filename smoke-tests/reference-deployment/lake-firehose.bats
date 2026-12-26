#!/usr/bin/env bats

setup_suite() {
    :
}

setup_file() {
    export CLICKSEC_LAKE_RUN_ID="${CLICKSEC_LAKE_RUN_ID:-p08p03-live}"
}

@test "lake firehose: admitted Connect image and worker configuration are pinned" {
    run test -s docker/iceberg-connect/Dockerfile
    [ "${status}" -eq 0 ]
    run test -s docker/iceberg-connect/connect-distributed.properties
    [ "${status}" -eq 0 ]
    run grep -F 'iceberg-kafka-connect.jar' docker/iceberg-connect/Dockerfile
    [ "${status}" -eq 0 ]
    run grep -F 'offset.flush.interval.ms=60000' docker/iceberg-connect/connect-distributed.properties
    [ "${status}" -eq 0 ]
}

@test "lake firehose: sink is tenant-bound and continuous writer ownership is singular" {
    run jq -e '
      .config["connector.class"] == "org.apache.iceberg.connect.IcebergSinkConnector" and
      .config["iceberg.tables.dynamic-enabled"] == "false" and
      .config["iceberg.tables"] == "${CLICKSEC_LAKE_NAMESPACE}.logs_v1" and
      .config["iceberg.tables.default-partition-by"] == "team_token"
    ' docker/iceberg-connect/logs-sink.json
    [ "${status}" -eq 0 ]

    run bash -c "docker compose -f docker-compose.yml -f docker-compose.reference.yml --profile firehose config 2>/dev/null | rg -c 'org.apache.iceberg.connect.IcebergSinkConnector'"
    [ "${status}" -eq 0 ]
    [ "${output}" -eq 1 ]
    run rg -ni 'flink' docker/iceberg-connect
    [ "${status}" -eq 1 ]
    run bash -c "docker compose -f docker-compose.yml -f docker-compose.reference.yml --profile firehose config --services 2>/dev/null | rg 'maintenance|flink'"
    [ "${status}" -eq 1 ]
}

@test "lake firehose: exact test-only crash boundaries require explicit release" {
    for hook in after_object_durable_before_catalog_commit after_catalog_commit_before_offset_commit; do
        run test -x "docker/iceberg-connect/fault-hooks/${hook}.sh"
        [ "${status}" -eq 0 ]
        run "docker/iceberg-connect/fault-hooks/${hook}.sh" describe
        [ "${status}" -eq 0 ]
        [[ "${output}" == *"receipt"* ]]
        [[ "${output}" == *"release"* ]]
    done
}

@test "lake firehose: default profile does not start firehose services" {
    run bash -c "docker compose -f docker-compose.yml -f docker-compose.reference.yml config --services | rg '^(kafka|iceberg-connect|lakekeeper|lakekeeper-migrate|postgres)$'"
    [ "${status}" -eq 1 ]
}

@test "lake firehose: live tracer, outage, both crash windows and negative faults reconcile" {
    [ "${CLICKSEC_LAKE_RUN_ID}" = "${CLICKSEC_LAKE_RUN_ID//[^a-zA-Z0-9_-]/}" ]
    run scripts/clicksec/lake-firehose-proof.sh "${CLICKSEC_LAKE_RUN_ID}"
    if [ "${status}" -ne 0 ]; then
        echo "${output}" >&3
    fi
    [ "${status}" -eq 0 ]
    [[ "${output}" == *"mappedRows=4"* ]]
    [[ "${output}" == *"clickhouseWriteOutage=PASS"* ]]
    [[ "${output}" == *"windowA=PASS"* ]]
    [[ "${output}" == *"windowB=PASS"* ]]
    [[ "${output}" == *"negativeFaults=BLOCKED"* ]]
    [[ "${output}" == *"cleanupResources=0"* ]]
}

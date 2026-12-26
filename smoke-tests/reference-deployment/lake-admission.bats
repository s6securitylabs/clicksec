#!/usr/bin/env bats

# Phase 8 is intentionally fail-closed. This admission suite runs before any
# product, dependency, Compose, schema, or runtime configuration mutation.
# Later admission probes may be added only after these host prerequisites pass.

# Bats automatically discovers the reference deployment's directory-wide
# setup_suite.bash. Admission owns isolated scratch resources and must not boot
# or mutate the product reference stack, so override that suite hook here.
setup_suite() {
    :
}

setup_file() {
    if [ "${CLICKSEC_PHASE8_ADMISSION:-}" != "1" ]; then
        echo "Phase 8 admission requires CLICKSEC_PHASE8_ADMISSION=1" >&3
        return 1
    fi
}

load_admission_manifest() {
    local manifest="${BATS_TEST_DIRNAME}/lake-admission/manifest.json"

    [ -s "${manifest}" ]
    jq -e '
        .schemaVersion == 1 and
        .support.os == "linux" and
        .support.arch == "amd64" and
        ([.components[] |
            has("name") and
            has("version") and
            has("artifact") and
            has("digest") and
            has("license") and
            has("owner") and
            has("failureBoundary") and
            has("updateTrigger") and
            has("exitPath")
        ] | all)
    ' "${manifest}" >/dev/null
}

run_admission_probe() {
    local probe="$1"
    shift

    run "${BATS_TEST_DIRNAME}/lake-admission/${probe}" "$@"
    if [ "${status}" -ne 0 ]; then
        echo "${output}" >&3
    fi
    [ "${status}" -eq 0 ]
}

@test "lake admission: v1 host is Linux amd64" {
    [ "$(uname -s)" = "Linux" ]
    [ "$(uname -m)" = "x86_64" ]
}

@test "lake admission: container daemon is reachable" {
    run docker version --format '{{.Server.Version}}'

    if [ "${status}" -ne 0 ]; then
        echo "Phase 8 admission BLOCKED: the container daemon is unreachable." >&3
        echo "Required live image, restart, signing, retention, and cleanup probes were not run." >&3
        echo "docker reported: ${output}" >&3
    fi

    [ "${status}" -eq 0 ]
    [ -n "${output}" ]
}

@test "lake admission: every component has an immutable six-field admission record" {
    load_admission_manifest
}

@test "lake admission: exact component images are Linux amd64 and digest locked" {
    run_admission_probe probe-component-images.sh
}

@test "lake admission: Kafka horizon and external replay lost acknowledgement are observable" {
    run_admission_probe probe-kafka-contracts.sh
}

@test "lake admission: Mongo commits operation history and pre-call intent atomically" {
    run_admission_probe probe-mongo-transactions.sh
}

@test "lake admission: gateway atomic switch survives every deterministic crash window" {
    run_admission_probe probe-gateway-contracts.sh
}

@test "lake admission: immutable export cohort survives source replacement and mutation" {
    run_admission_probe probe-export-cohort.sh
}

@test "lake admission: catalog signs tenant storage and objects report at-rest encryption" {
    run_admission_probe probe-catalog-storage.sh
}

@test "lake admission: Iceberg Connect distribution and bounded maintenance API are exact" {
    run_admission_probe probe-iceberg-artifacts.sh
}

@test "lake admission: Connect commits mapped logs and ClickHouse reads a bounded tenant slice" {
    run_admission_probe probe-connect-reader.sh
}

@test "lake admission: pre-admission product bytes remain unchanged" {
    run git diff --exit-code -- \
        package.json \
        yarn.lock \
        packages/otel-collector \
        docker-compose.reference.yml \
        docker/otel-collector/schema

    [ "${status}" -eq 0 ]
}

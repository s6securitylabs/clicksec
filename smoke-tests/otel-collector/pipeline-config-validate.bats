#!/usr/bin/env bats

setup_file() {
    export PROJECT_ROOT="$(cd ../.. && pwd)"
    export RENDER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/clicksec-pipeline-validate.XXXXXX")"
    export IMAGE_ID="$(docker compose images -q otel-collector)"
    if [ -z "$IMAGE_ID" ]; then
        docker compose build otel-collector
        export IMAGE_ID="$(docker compose images -q otel-collector)"
    fi

    local syslog_fixture
    syslog_fixture="$(<"$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/syslog-pipeline.json")"
    PIPELINE_FIXTURE_JSON="$syslog_fixture" \
        yarn --cwd "$PROJECT_ROOT/packages/api" render:collector-configs "$RENDER_DIR"
    render_fixture "syslog-tcp-rfc5424" "$syslog_fixture"
    render_fixture \
        "lifecycle-otlp-clickhouse" \
        "$(<"$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/lifecycle-otlp-clickhouse.json")"
    while IFS= read -r fixture; do
        render_fixture "$(jq -r '.case' <<<"$fixture")" "$fixture"
    done < <(
        jq -c '.[]' \
            "$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/source-matrix.json"
    )
    cp "$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/broken-unknown-receiver.yaml" \
        "$RENDER_DIR/broken-unknown-receiver.yaml"
    chmod 755 "$RENDER_DIR"
}

teardown_file() {
    rm -rf "$RENDER_DIR"
}

collector_validate() {
    docker run --rm \
        --entrypoint /otelcontribcol \
        -e CLICKHOUSE_ENDPOINT=tcp://127.0.0.1:9000 \
        -e CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT=127.0.0.1:9090 \
        -e CLICKHOUSE_USER=default \
        -e CLICKHOUSE_PASSWORD= \
        -e HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default \
        -e HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=false \
        -e HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE=false \
        -e HYPERDX_OTEL_EXPORTER_TABLES_TTL=720h \
        -e HYPERDX_OTEL_BATCH_SEND_BATCH_SIZE=1000 \
        -e HYPERDX_OTEL_BATCH_SEND_BATCH_MAX_SIZE=0 \
        -e HYPERDX_OTEL_BATCH_TIMEOUT=1s \
        -e HYPERDX_LOG_LEVEL=info \
        -e OTLP_AUTH_TOKEN=PIPELINE_VALIDATE_TOKEN \
        -e OIDC_ISSUER_URL=http://example.invalid \
        -e OIDC_AUDIENCE=pipeline-validation \
        -e PIPELINE_KAFKA_PASSWORD=PIPELINE_VALIDATE_KAFKA_PASSWORD \
        -e K8S_NODE_NAME=kubelet.invalid \
        -e CLICKSEC_GATEWAY_ID=pipeline-validation \
        -e CLICKSEC_GATEWAY_INCARNATION=1 \
        -v "$PROJECT_ROOT/docker/otel-collector/config.yaml:/tmp/cfg/bootstrap.yaml:ro" \
        -v "$RENDER_DIR:/tmp/cfg/generated:ro" \
        "$IMAGE_ID" validate "$@"
}

render_fixture() {
    local case_name="$1"
    local fixture="$2"
    local case_dir="$RENDER_DIR/$case_name"
    mkdir -p "$case_dir"
    PIPELINE_FIXTURE_JSON="$fixture" \
        yarn --cwd "$PROJECT_ROOT/packages/api" render:collector-configs "$case_dir"
    chmod 755 "$case_dir"
}

validate_fixture() {
    collector_validate \
        --config=file:/tmp/cfg/bootstrap.yaml \
        --config="file:/tmp/cfg/generated/$1/config.pipeline.yaml"
}

@test "pinned collector validates the generated standalone base" {
    run collector_validate \
        --config=file:/tmp/cfg/bootstrap.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.yaml
    [ "$status" -eq 0 ]
}

@test "pinned collector validates the generated static-auth overlay" {
    run collector_validate \
        --config=file:/tmp/cfg/bootstrap.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.auth.yaml
    [ "$status" -eq 0 ]
}

@test "pinned collector validates the generated OIDC overlay" {
    run collector_validate \
        --config=file:/tmp/cfg/bootstrap.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.oidc.yaml
    [ "$status" -eq 0 ]
}

@test "pinned collector validates the generated PromQL overlay" {
    run collector_validate \
        --config=file:/tmp/cfg/bootstrap.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.promql.yaml
    [ "$status" -eq 0 ]
}

@test "pinned collector validates a generated syslog pipeline" {
    run validate_fixture syslog-tcp-rfc5424
    [ "$status" -eq 0 ]
}

@test "pinned collector reports canonical PIPE-06 receiver factory identifiers" {
    run docker run --rm --entrypoint /otelcontribcol "$IMAGE_ID" components
    [ "$status" -eq 0 ]
    local receivers
    receivers="$(awk '
        /^receivers:$/ { in_receivers = 1; next }
        in_receivers && /^[[:alpha:]]/ { exit }
        in_receivers { print }
    ' <<<"$output")"
    [[ "$receivers" == *"- name: file_log"* ]]
    [[ "$receivers" == *"- name: host_metrics"* ]]
    [[ "$receivers" == *"- name: journald"* ]]
    [[ "$receivers" == *"- name: k8s_cluster"* ]]
    [[ "$receivers" == *"- name: kafka"* ]]
    [[ "$receivers" == *"- name: kubelet_stats"* ]]
    [[ "$receivers" == *"- name: syslog"* ]]
    [[ "$receivers" == *"- name: webhook_event"* ]]
    [[ "$receivers" == *"- name: windows_event_log"* ]]
}

@test "pinned collector validates syslog UDP/RFC3164" {
    run validate_fixture syslog-udp-rfc3164
    [ "$status" -eq 0 ]
}

@test "pinned collector validates file log" {
    run validate_fixture file-log
    [ "$status" -eq 0 ]
}

@test "pinned collector validates journald config" {
    run validate_fixture journald
    [ "$status" -eq 0 ]
}

@test "pinned collector parses Windows Event Log and reports the Linux runtime constraint" {
    run validate_fixture windows-event-log
    [ "$status" -ne 0 ]
    [[ "$output" == *'failed to create "windows_event_log/'* ]]
    [[ "$output" == *"only supported on Windows"* ]]
    [[ "$output" != *"unknown type"* ]]
}

@test "pinned collector validates Kafka without SASL" {
    run validate_fixture kafka
    [ "$status" -eq 0 ]
}

@test "pinned collector validates Kafka SASL PLAIN" {
    run validate_fixture kafka-sasl-plain
    [ "$status" -eq 0 ]
}

@test "pinned collector validates Kafka SASL SCRAM-SHA-256" {
    run validate_fixture kafka-sasl-scram-sha-256
    [ "$status" -eq 0 ]
}

@test "pinned collector validates Kafka SASL SCRAM-SHA-512" {
    run validate_fixture kafka-sasl-scram-sha-512
    [ "$status" -eq 0 ]
}

@test "pinned collector validates webhook event" {
    run validate_fixture webhook
    [ "$status" -eq 0 ]
}

@test "pinned collector validates Kubernetes cluster config" {
    run validate_fixture kubernetes-cluster
    [ "$status" -eq 0 ]
}

@test "pinned collector parses kubelet stats config and reports the missing service-account runtime" {
    run validate_fixture kubernetes-kubelet
    [ "$status" -ne 0 ]
    [[ "$output" == *'failed to create "kubelet_stats/'* ]]
    [[ "$output" == *"serviceaccount"* ]]
    [[ "$output" != *"unknown type"* ]]
}

@test "pinned collector validates every admitted host metrics scraper" {
    run validate_fixture host-metrics
    [ "$status" -eq 0 ]
}

@test "pinned collector validates a pipeline using the native OTLP receiver" {
    run validate_fixture otlp
    [ "$status" -eq 0 ]
}

@test "pinned collector validates lifecycle terminal-result delivery" {
    local rendered="$RENDER_DIR/lifecycle-otlp-clickhouse/config.pipeline.yaml"
    grep -q 'clicksec_lifecycle/pipe-lifecycle-otlp-clickhouse' "$rendered"
    grep -q 'wait_for_result: true' "$rendered"
    ! grep -q 'file_storage/queue-gateway-lifecycle-otlp-clickhouse' "$rendered"

    run validate_fixture lifecycle-otlp-clickhouse
    [ "$status" -eq 0 ]
}

@test "validation harness rejects an unknown receiver" {
    run collector_validate \
        --config=file:/tmp/cfg/bootstrap.yaml \
        --config=file:/tmp/cfg/generated/config.standalone.yaml \
        --config=file:/tmp/cfg/generated/broken-unknown-receiver.yaml
    [ "$status" -ne 0 ]
    [[ "$output" == *"definitely_missing"* ]]
}

#!/usr/bin/env bats

setup_file() {
    export PROJECT_ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)"
    export QUEUE_RUNTIME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/clicksec-queue-states.XXXXXX")"
    export QUEUE_STATE_VOLUME="clicksec-queue-state-$$"
    export QUEUE_STATE_CONTAINER="clicksec-queue-state-$$"
    export IMAGE_ID="$(docker compose images -q otel-collector)"
    local fixture
    fixture="$(<"$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/syslog-pipeline.json")"
    PIPELINE_FIXTURE_JSON="$fixture" \
        yarn --cwd "$PROJECT_ROOT/packages/api" render:collector-configs "$QUEUE_RUNTIME_DIR"
    chmod 755 "$QUEUE_RUNTIME_DIR"
}

teardown_file() {
    docker rm -f "$QUEUE_STATE_CONTAINER" >/dev/null 2>&1 || true
    docker volume rm "$QUEUE_STATE_VOLUME" >/dev/null 2>&1 || true
    rm -rf "$QUEUE_RUNTIME_DIR"
}

compose_json() {
    docker compose "$@" config --format json 2>/dev/null
}

assert_role_mount() {
    local config="$1"
    local service="$2"
    local source="$3"
    local role="$4"

    jq -e \
        --arg service "$service" \
        --arg source "$source" \
        --arg target "/var/lib/clicksec/queues/$role" \
        '.services[$service].volumes
          | map(select(.target == $target))
          | length == 1 and
            .[0].type == "volume" and
            .[0].source == $source and
            (.[0].read_only // false) == false' <<<"$config"
}

queue_validate() {
    docker run --rm \
        --entrypoint /otelcontribcol \
        -e CLICKHOUSE_ENDPOINT=tcp://127.0.0.1:9000 \
        -e CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT=127.0.0.1:9090 \
        -e CLICKHOUSE_USER=default \
        -e CLICKHOUSE_PASSWORD= \
        -e HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default \
        -e HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=false \
        -e HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE=false \
        -e HYPERDX_OTEL_EXPORTER_TABLES_TTL=24h \
        -e HYPERDX_OTEL_BATCH_SEND_BATCH_SIZE=1000 \
        -e HYPERDX_OTEL_BATCH_SEND_BATCH_MAX_SIZE=0 \
        -e HYPERDX_OTEL_BATCH_TIMEOUT=1s \
        -e HYPERDX_LOG_LEVEL=info \
        -v "$PROJECT_ROOT/docker/otel-collector/config.yaml:/fixture/bootstrap.yaml:ro" \
        -v "$QUEUE_RUNTIME_DIR:/fixture/generated:ro" \
        "$@" \
        "$IMAGE_ID" validate \
        --config=file:/fixture/bootstrap.yaml \
        --config=file:/fixture/generated/config.pipeline.yaml
}

queue_state_run() {
    timeout 5 docker run --rm \
        --entrypoint /otelcontribcol \
        -v "$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/queue-state.yaml:/fixture/queue-state.yaml:ro" \
        "$@" \
        "$IMAGE_ID" --config=/fixture/queue-state.yaml
}

@test "base Compose grants the gateway only its named persistent queue volume" {
    run compose_json -f "$PROJECT_ROOT/docker-compose.yml"
    [ "$status" -eq 0 ]
    assert_role_mount "$output" otel-collector otel_gateway_queues gateway
    jq -e '.volumes.otel_gateway_queues != null' <<<"$output"
}

@test "dev and CI Compose keep distinct named gateway queue volumes" {
    local dev ci
    dev="$(compose_json -f "$PROJECT_ROOT/docker-compose.dev.yml")"
    ci="$(compose_json -f "$PROJECT_ROOT/docker-compose.ci.yml")"

    assert_role_mount "$dev" otel-collector otel_gateway_queues gateway
    assert_role_mount "$ci" otel-collector otel_gateway_queues gateway
    jq -e '.volumes.otel_gateway_queues.name | contains("dev")' <<<"$dev"
    jq -e '.volumes.otel_gateway_queues.name | contains("ci")' <<<"$ci"
}

@test "merged reference Compose isolates gateway and edge queue volumes" {
    run compose_json \
        -f "$PROJECT_ROOT/docker-compose.yml" \
        -f "$PROJECT_ROOT/docker-compose.reference.yml"
    [ "$status" -eq 0 ]

    assert_role_mount "$output" otel-collector ref_otel_gateway_queues gateway
    assert_role_mount "$output" otel-collector-edge ref_otel_edge_queues edge
    jq -e '
      .volumes.ref_otel_gateway_queues != null and
      .volumes.ref_otel_edge_queues != null and
      .volumes.ref_otel_gateway_queues.name != .volumes.ref_otel_edge_queues.name
    ' <<<"$output"
}

@test "collector queue mounts are named and never anonymous or cross-role" {
    local config
    config="$(compose_json \
        -f "$PROJECT_ROOT/docker-compose.yml" \
        -f "$PROJECT_ROOT/docker-compose.reference.yml")"

    jq -e '
      [
        .services["otel-collector"].volumes[],
        .services["otel-collector-edge"].volumes[]
        | select(.target | startswith("/var/lib/clicksec/queues/"))
      ] as $mounts
      | ($mounts | length) == 2
        and all($mounts[]; .type == "volume" and (.source | length > 0))
        and ($mounts | map(.target) | unique | length) == 2
    ' <<<"$config"
}

@test "collector image pre-creates least-writable non-root role roots" {
    run grep -F \
        'install -d -m 0700 -o ${USER_UID} -g ${USER_GID} /var/lib/clicksec/queues/edge /var/lib/clicksec/queues/gateway' \
        "$PROJECT_ROOT/docker/otel-collector/Dockerfile"
    [ "$status" -eq 0 ]
}

@test "pinned collector accepts a writable persistent queue store" {
    docker volume create "$QUEUE_STATE_VOLUME"
    docker run -d --name "$QUEUE_STATE_CONTAINER" \
        --entrypoint /otelcontribcol \
        -v "$QUEUE_STATE_VOLUME:/var/lib/clicksec/queues/edge" \
        -v "$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/queue-state.yaml:/fixture/queue-state.yaml:ro" \
        "$IMAGE_ID" --config=/fixture/queue-state.yaml
    sleep 1
    run docker inspect --format '{{.State.Running}}' "$QUEUE_STATE_CONTAINER"
    [ "$status" -eq 0 ]
    [ "$output" = "true" ]
    docker rm -f "$QUEUE_STATE_CONTAINER"
}

@test "pinned collector fails closed when the queue root is not writable" {
    local root="$QUEUE_RUNTIME_DIR/unwritable-edge"
    mkdir "$root"
    chmod 0555 "$root"

    run queue_state_run \
        -v "$root:/var/lib/clicksec/queues/edge:ro"
    [ "$status" -ne 0 ]
    [ "$status" -ne 124 ]
    [[ "$output" =~ read-only|permission\ denied ]]
}

@test "pinned collector reports a full queue filesystem without memory fallback" {
    run timeout 5 docker run --rm \
        --tmpfs /var/lib/clicksec/queues/edge:rw,nosuid,nodev,noexec,size=64k,mode=0700,uid=10001,gid=10001 \
        -v "$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/queue-state.yaml:/fixture/queue-state.yaml:ro" \
        --entrypoint /bin/sh \
        "$IMAGE_ID" -c \
        'dd if=/dev/zero of=/var/lib/clicksec/queues/edge/full bs=1024 count=64 2>/dev/null || true; exec /otelcontribcol --config=/fixture/queue-state.yaml'
    [ "$status" -ne 0 ]
    [ "$status" -ne 124 ]
    [[ "$output" == *"no space left on device"* ]]
    [[ "$output" != *"memory queue"* ]]
}

@test "pinned collector rejects a corrupt store when recreate is disabled" {
    docker volume create "$QUEUE_STATE_VOLUME" >/dev/null
    docker run -d --name "$QUEUE_STATE_CONTAINER" \
        --entrypoint /otelcontribcol \
        -v "$QUEUE_STATE_VOLUME:/var/lib/clicksec/queues/edge" \
        -v "$PROJECT_ROOT/smoke-tests/otel-collector/data/pipeline-validate/queue-state.yaml:/fixture/queue-state.yaml:ro" \
        "$IMAGE_ID" --config=/fixture/queue-state.yaml
    sleep 1
    docker rm -f "$QUEUE_STATE_CONTAINER"
    local store
    store="$(docker run --rm \
        -v "$QUEUE_STATE_VOLUME:/queue" \
        alpine:3.23 find /queue -type f -print -quit)"
    [ -n "$store" ]
    docker run --rm --user 0:0 \
        -v "$QUEUE_STATE_VOLUME:/queue" \
        alpine:3.23 /bin/sh -c 'printf corrupt-store > "$1"' _ "$store"

    run queue_state_run \
        -v "$QUEUE_STATE_VOLUME:/var/lib/clicksec/queues/edge"
    [ "$status" -ne 0 ]
    [ "$status" -ne 124 ]
    [[ "$output" =~ corrupt|checksum|invalid|database ]]
    [[ "$output" != *"recreated"* ]]
}

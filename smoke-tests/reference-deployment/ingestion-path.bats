#!/usr/bin/env bats

# Exercises DEPLOY-03: source → otlp/edge:4319 → logs/edge-forward
# (otlphttp/gateway) → gateway otlp/hyperdx:4318 → ClickHouse
# default.otel_logs. This suite never emits to 4318. A matching row in
# the gateway's default database plus zero matching rows in the edge's
# edge_direct database proves transit.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

@test "ingestion-path: fixture emitted to the edge appears in the gateway default database" {
    emit_otel_data "http://localhost:4319" "data/ingestion-path/edge-fixture" "logs"
    wait_for_rows 29000 "SELECT count() FROM default.otel_logs WHERE ResourceAttributes['suite-id'] = 'reference-deployment' AND ResourceAttributes['test-id'] = 'edge-fixture'" 1
    assert_ref_data "data/ingestion-path/edge-fixture"
}

@test "ingestion-path: fixture does not land in the edge collector's edge_direct database" {
    # The first test already waited for the gateway row. Isolation is an
    # exact-zero check: wait_for_rows treats expected 0 as immediately
    # true (count >= 0), so query once instead.
    local count
    count="$(clickhouse-client --port=29000 --query="SELECT count() FROM edge_direct.otel_logs WHERE ResourceAttributes['suite-id'] = 'reference-deployment' AND ResourceAttributes['test-id'] = 'edge-fixture'")"
    [ "${count}" = "0" ]
}

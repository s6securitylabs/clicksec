#!/usr/bin/env bats

# Exercises DEPLOY-04: both enrolled agents persist APPLIED state and the
# transition counter is observable in ClickHouse via app self-telemetry.
# Durable per-agent state is the primary evidence: unlike the status-only
# metric, it is agent-scoped and survives an API process restart.
#
# The metric remains secondary, low-cardinality operational evidence. The
# clean unaided HS-3 run on 2026-08-15 observed cumulative temporality and a
# max(APPLIED) value of 2, one transition for each freshly enrolled agent.
# Test 2 independently proves the delivered gateway config took effect.
# FAILED is not smoked; unit tests cover transition accounting.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

# OTel AggregationTemporality: 1 = delta, 2 = cumulative. Observed live
# and recorded in the test comment after the first green run.
_applied_aggregate_query() {
    local temp
    temp="$(
        clickhouse-client --port=29000 --query \
            "SELECT any(AggregationTemporality) FROM default.otel_metrics_sum WHERE MetricName = 'hyperdx.opamp.remote_config_applications' AND Attributes['status'] = 'APPLIED'"
    )"
    if [ "${temp}" = "1" ]; then
        echo "SELECT toUInt64(sum(Value)) FROM default.otel_metrics_sum WHERE MetricName = 'hyperdx.opamp.remote_config_applications' AND Attributes['status'] = 'APPLIED'"
    else
        # cumulative (2) or unspecified: max(Value) is the counter reading
        echo "SELECT toUInt64(max(Value)) FROM default.otel_metrics_sum WHERE MetricName = 'hyperdx.opamp.remote_config_applications' AND Attributes['status'] = 'APPLIED'"
    fi
}

@test "opamp-status: both agents persist APPLIED and the observed transition floor lands in ClickHouse" {
    local applied_agents
    applied_agents="$(
        docker compose exec -T db mongo --quiet hyperdx --eval \
            'db.agents.countDocuments({"remoteConfigStatus.status":"APPLIED"})'
    )"
    [ "${applied_agents}" = "2" ]

    # Secondary evidence: wait for any row so temporality is readable, then
    # require the observed clean-boot floor. Delta uses sum(Value); cumulative
    # (the HS-3 observation) uses max(Value). The poll budget is unchanged.
    wait_for_rows 29000 \
        "SELECT count() FROM default.otel_metrics_sum WHERE MetricName = 'hyperdx.opamp.remote_config_applications' AND Attributes['status'] = 'APPLIED'" \
        1 \
        360
    local q
    q="$(_applied_aggregate_query)"
    wait_for_rows 29000 "${q}" 2 360
}

@test "opamp-status: unauthenticated OTLP to the published gateway 4318 is refused and the keyed edge path still delivers" {
    # Base compose publishes 4318 on 0.0.0.0 — this is not host-level
    # edge-only ingress. After registration the applied remote config
    # attaches bearertokenauth/hyperdx; an unauthenticated POST must be
    # 401 or 403. That is end-to-end proof the gateway applied the
    # delivered config.
    local code
    code="$(
        curl -sS -o /tmp/ref-unauth.otlp -w '%{http_code}' \
            -X POST 'http://127.0.0.1:4318/v1/logs' \
            -H 'Content-Type: application/json' \
            --data '{"resourceLogs":[{"resource":{"attributes":[]},"scopeLogs":[{"scope":{},"logRecords":[{"body":{"stringValue":"unauth-probe"}}]}]}]}'
    )"
    if [ "${code}" != "401" ] && [ "${code}" != "403" ]; then
        echo "❌ unauthenticated POST to gateway :4318 returned ${code} (want 401 or 403)" >&3
        return 1
    fi

    # Keyed path: emit only to the edge :4319 (authorization header is
    # injected by the edge exporter from EDGE_INGESTION_API_KEY). Give this
    # probe its own test id so ingestion-path's exact-one snapshot remains
    # independent when both files run in the documented order.
    local payload="${REF_SUITE_TMP}/opamp-keyed-probe.json"
    jq '
        (.resourceLogs[0].resource.attributes[] |
            select(.key == "test-id") |
            .value.stringValue) = "opamp-keyed-probe" |
        .resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue =
            "clicksec-reference-opamp-keyed-probe"' \
        data/ingestion-path/edge-fixture/input.json > "${payload}"
    curl -fsS -X POST 'http://127.0.0.1:4319/v1/logs' \
        -H 'Content-Type: application/json' \
        --data @"${payload}" >/dev/null
    wait_for_rows 29000 \
        "SELECT count() FROM default.otel_logs WHERE ResourceAttributes['suite-id'] = 'reference-deployment' AND ResourceAttributes['test-id'] = 'opamp-keyed-probe'" \
        1
}

@test "opamp-status: status vocabulary is bounded to the server allowlist" {
    local unexpected
    unexpected="$(
        clickhouse-client --port=29000 --query \
            "SELECT arrayStringConcat(groupUniqArray(Attributes['status']), ',') FROM default.otel_metrics_sum WHERE MetricName = 'hyperdx.opamp.remote_config_applications' AND Attributes['status'] NOT IN ('UNSET', 'APPLIED', 'APPLYING', 'FAILED', 'unknown')"
    )"
    if [ -n "${unexpected}" ]; then
        echo "❌ unbounded status label(s): ${unexpected}" >&3
        return 1
    fi
}

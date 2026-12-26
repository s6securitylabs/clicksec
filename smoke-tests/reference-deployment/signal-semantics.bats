#!/usr/bin/env bats

# P2: log, trace and metric hot-store paths retain their signal semantics.
# Traces and metrics are sent to the gateway with the team key (the edge's
# otlp/edge receiver forwards logs only in this reference profile) and must
# land in their own typed tables with their structure intact, never flattened
# into otel_logs. Log transit is covered by ingestion-path.bats.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

setup_file() {
    export SIGNAL_RUN="signal-$$-$(date +%s)"
    # Now, so table TTLs cannot discard the rows under the test.
    export SIGNAL_NOW_NS="$(date +%s)000000000"
}

_ch() {
    clickhouse-client --port=29000 --query="$1"
}

_post_gateway() {
    local signal=$1 body=$2
    curl -sS -o /dev/null -w '%{http_code}' \
        -X POST "http://127.0.0.1:4318/v1/${signal}" \
        -H 'Content-Type: application/json' \
        -H "Authorization: ${HYPERDX_API_KEY}" \
        --data "${body}"
}

_resource() {
    jq -cn --arg run "${SIGNAL_RUN}" '{attributes: [
        {key: "service.name", value: {stringValue: "signal-semantics"}},
        {key: "clicksec.smoke.run", value: {stringValue: $run}}]}'
}

@test "signal-semantics: traces require the team key at the gateway" {
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST 'http://127.0.0.1:4318/v1/traces' \
        -H 'Content-Type: application/json' --data '{"resourceSpans":[]}')"
    [ "${code}" = "401" ] || [ "${code}" = "403" ]
}

@test "signal-semantics: spans keep trace structure in otel_traces" {
    [ -n "${HYPERDX_API_KEY:-}" ] || skip "team key unavailable (CLICKSEC_SMOKE_SCOPE=api)"
    local body code
    body="$(jq -cn --argjson resource "$(_resource)" --arg t "${SIGNAL_NOW_NS}" '{resourceSpans: [{
        resource: $resource,
        scopeSpans: [{scope: {}, spans: [
          {traceId: "7c9f0000000000000000000000000001", spanId: "7c9f000000000001",
           name: "signal-root", kind: 2,
           startTimeUnixNano: $t, endTimeUnixNano: $t,
           attributes: [{key: "http.method", value: {stringValue: "GET"}}]},
          {traceId: "7c9f0000000000000000000000000001", spanId: "7c9f000000000002",
           parentSpanId: "7c9f000000000001", name: "signal-child", kind: 3,
           startTimeUnixNano: $t, endTimeUnixNano: $t}
        ]}]}]}')"
    code="$(_post_gateway traces "${body}")"
    [ "${code}" = "200" ]
    wait_for_rows 29000 "SELECT count() FROM default.otel_traces WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}'" 2
    [ "$(_ch "SELECT SpanName, ParentSpanId = '' AS root, SpanKind, toString(SpanAttributes['http.method']) FROM default.otel_traces WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}' ORDER BY SpanName FORMAT CSV")" = \
      "$(printf '"signal-child",0,"Client",""\n"signal-root",1,"Server","GET"')" ]
    [ "$(_ch "SELECT uniqExact(TraceId) FROM default.otel_traces WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}'")" = "1" ]
    [ "$(_ch "SELECT count() FROM default.otel_logs WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}'")" = "0" ]
}

@test "signal-semantics: gauges and monotonic sums keep their metric types" {
    [ -n "${HYPERDX_API_KEY:-}" ] || skip "team key unavailable (CLICKSEC_SMOKE_SCOPE=api)"
    local body code
    body="$(jq -cn --argjson resource "$(_resource)" --arg t "${SIGNAL_NOW_NS}" '{resourceMetrics: [{
        resource: $resource,
        scopeMetrics: [{scope: {}, metrics: [
          {name: "clicksec.smoke.temperature", unit: "Cel",
           gauge: {dataPoints: [{timeUnixNano: $t, asDouble: 21.5}]}},
          {name: "clicksec.smoke.requests", unit: "1",
           sum: {aggregationTemporality: 2, isMonotonic: true,
                 dataPoints: [{startTimeUnixNano: $t, timeUnixNano: $t, asInt: "42"}]}}
        ]}]}]}')"
    code="$(_post_gateway metrics "${body}")"
    [ "${code}" = "200" ]
    wait_for_rows 29000 "SELECT count() FROM default.otel_metrics_gauge WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}'" 1
    wait_for_rows 29000 "SELECT count() FROM default.otel_metrics_sum WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}'" 1
    [ "$(_ch "SELECT MetricName, Value FROM default.otel_metrics_gauge WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}' FORMAT CSV")" = \
      '"clicksec.smoke.temperature",21.5' ]
    [ "$(_ch "SELECT MetricName, Value, IsMonotonic, AggregationTemporality FROM default.otel_metrics_sum WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}' FORMAT CSV")" = \
      '"clicksec.smoke.requests",42,true,2' ]
    [ "$(_ch "SELECT count() FROM default.otel_logs WHERE ResourceAttributes['clicksec.smoke.run'] = '${SIGNAL_RUN}'")" = "0" ]
}

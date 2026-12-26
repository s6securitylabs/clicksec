#!/usr/bin/env bats

# P2 / REQ-edge-gateway-topology: an operator-authored managed edge pipeline
# with an OTLP source and a host-metrics source forwards logs, traces and
# metrics through the gateway into their own typed hot-store tables. signal-semantics.bats proves the
# gateway half; this proves the edge -> gateway transit through the product
# path: session API -> shared compiler -> OpAMP -> edge otlp/hyperdx ->
# otlp-http managed-gateway exporter -> gateway -> ClickHouse.
#
# The edge's own baseline exporter writes to the separate `edge_direct`
# database, so a row in `default` with the managed pipeline's event identity
# can only have arrived through the gateway.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

setup_file() {
    export TRANSIT_RUN="edge-transit-$$-$(date +%s)"
    export TRANSIT_NOW_NS="$(date +%s)000000000"
}

_ch() {
    clickhouse-client --port=29000 --query="$1"
}

_edge_applied_hash() {
    docker compose exec -T db mongo --quiet hyperdx --eval '
        db.agents.find({role:"edge"}).sort({lastSeen:-1}).limit(1).forEach(function (a) {
            var s = a.remoteConfigStatus || {};
            print((s.status || "") + " " + (s.lastRemoteConfigHash || ""));
        });'
}

_wait_for_edge_apply_after() {
    local previous=$1 attempt=0 state=""
    while [ "${attempt}" -lt 180 ]; do
        state="$(_edge_applied_hash)"
        if [ "${state%% *}" = "APPLIED" ] && [ -n "${state#* }" ] && [ "${state#* }" != "${previous}" ]; then
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 1
    done
    echo "❌ edge did not report APPLIED with a new config hash within 180s (last: ${state})" >&3
    return 1
}

# The edge OTLP receiver is not published on the host; send from inside the
# compose network with the app container's Node runtime. The body travels on
# stdin and the team key in the environment, never on a command line.
_post_edge() {
    local signal=$1 body=$2
    printf '%s' "${body}" | docker compose exec -T -e SIGNAL="${signal}" \
        -e EDGE_KEY="${HYPERDX_API_KEY}" app node -e '
            let body = "";
            process.stdin.on("data", c => (body += c));
            process.stdin.on("end", async () => {
                const r = await fetch(`http://otel-collector-edge:4318/v1/${process.env.SIGNAL}`, {
                    method: "POST",
                    headers: {"content-type": "application/json", authorization: process.env.EDGE_KEY},
                    body,
                });
                process.stdout.write(String(r.status));
            });'
}

_resource() {
    jq -cn --arg run "${TRANSIT_RUN}" '{attributes: [
        {key: "service.name", value: {stringValue: "edge-signal-transit"}},
        {key: "clicksec.smoke.run", value: {stringValue: $run}}]}'
}

_traces_body() {
    jq -cn --argjson resource "$(_resource)" --arg t "${TRANSIT_NOW_NS}" '{resourceSpans: [{
        resource: $resource,
        scopeSpans: [{scope: {}, spans: [
          {traceId: "5e0e0000000000000000000000000001", spanId: "5e0e000000000001",
           name: "transit-root", kind: 2,
           startTimeUnixNano: $t, endTimeUnixNano: $t,
           attributes: [{key: "http.method", value: {stringValue: "POST"}}]},
          {traceId: "5e0e0000000000000000000000000001", spanId: "5e0e000000000002",
           parentSpanId: "5e0e000000000001", name: "transit-child", kind: 3,
           startTimeUnixNano: $t, endTimeUnixNano: $t}
        ]}]}]}'
}

_metrics_body() {
    # Two cumulative points of one series, ten seconds apart: a rate over
    # them needs both rows to stay in the same series.
    jq -cn --argjson resource "$(_resource)" --arg t "${TRANSIT_NOW_NS}" \
        --arg t2 "$((${TRANSIT_NOW_NS%000000000} + 10))000000000" '{resourceMetrics: [{
        resource: $resource,
        scopeMetrics: [{scope: {}, metrics: [
          {name: "clicksec.transit.temperature", unit: "Cel",
           gauge: {dataPoints: [{timeUnixNano: $t, asDouble: 19.25}]}},
          {name: "clicksec.transit.requests", unit: "1",
           sum: {aggregationTemporality: 2, isMonotonic: true, dataPoints: [
             {startTimeUnixNano: $t, timeUnixNano: $t, asInt: "7",
              attributes: [{key: "route", value: {stringValue: "/login"}}]},
             {startTimeUnixNano: $t, timeUnixNano: $t2, asInt: "12",
              attributes: [{key: "route", value: {stringValue: "/login"}}]}]}}
        ]}]}]}'
}

_logs_body() {
    jq -cn --argjson resource "$(_resource)" --arg t "${TRANSIT_NOW_NS}" '{resourceLogs: [{
        resource: $resource,
        scopeLogs: [{scope: {}, logRecords: [
          {timeUnixNano: $t, severityText: "INFO", body: {stringValue: "edge transit log"}}
        ]}]}]}'
}

_run_where() {
    printf "ResourceAttributes['clicksec.smoke.run'] = '%s'" "${TRANSIT_RUN}"
}

@test "edge-signal-transit: a managed OTLP and host-metrics edge pipeline forwards logs, traces and metrics through the gateway with their semantics" {
    [ -n "${HYPERDX_API_KEY:-}" ] || skip "team key unavailable (CLICKSEC_SMOKE_SCOPE=api)"
    local api_base="http://${REF_API_HOST}:${REF_API_PORT}"
    local out="${REF_SUITE_TMP}/edge-transit-pipeline.json"
    local before code pipeline_id where attempt status team_id started
    team_id="$(curl -sS -b "${REF_COOKIE_JAR}" "${api_base}/team" | jq -r '.id // ._id')"
    [ -n "${team_id}" ] && [ "${team_id}" != "null" ]
    started="$(date -u +%s)"

    before="$(_edge_applied_hash)"
    before="${before#* }"

    code="$(jq -cn --arg run "${TRANSIT_RUN}" '{
        schemaVersion: 1, version: 1, name: ("Reference OTLP edge transit " + $run),
        enabled: true, target: {role: "edge"},
        sources: [{name: "otlp-in", kind: "otlp"},
                  {name: "host-in", kind: "hostmetrics", scrapers: ["memory"]}],
        processors: [{preset: "batch-memory"}],
        routes: [{from: "otlp-in", to: "gateway"}, {from: "host-in", to: "gateway"}],
        destinations: [{destinationId: "5e0e5e0e-0000-4000-8000-000000000001",
            name: "gateway", kind: "otlp-http", endpoint: "managed-gateway",
            enabled: true, signals: ["logs", "metrics", "traces"]}]
    }' | curl -sS -o "${out}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
        -X POST "${api_base}/pipelines" -H 'Content-Type: application/json' --data @-)"
    if [ "${code}" != "201" ]; then
        echo "❌ POST /pipelines returned ${code}: $(cat "${out}")" >&3
        return 1
    fi
    pipeline_id="$(jq -r '.id' "${out}")"
    [ -n "${pipeline_id}" ]
    _wait_for_edge_apply_after "${before}"

    # APPLIED is not an atomic barrier for the replacement pipeline: resend
    # the same traces until the managed path delivers them (a resend of an
    # identical span is the same event identity, asserted below).
    where="$(_run_where)"
    attempt=0
    until [ "$(_ch "SELECT count() FROM default.otel_traces WHERE ${where}")" -ge 2 ] 2>/dev/null; do
        [ "${attempt}" -lt 30 ] || { echo "❌ traces did not transit within 60s" >&3; return 1; }
        status="$(_post_edge traces "$(_traces_body)")"
        [ "${status}" = "200" ] || echo "   edge traces POST returned ${status}" >&3
        attempt=$((attempt + 1))
        sleep 2
    done

    [ "$(_post_edge metrics "$(_metrics_body)")" = "200" ]
    [ "$(_post_edge logs "$(_logs_body)")" = "200" ]
    wait_for_rows 29000 "SELECT count() FROM default.otel_metrics_gauge WHERE ${where}" 1
    wait_for_rows 29000 "SELECT count() FROM default.otel_metrics_sum WHERE ${where}" 2
    wait_for_rows 29000 "SELECT count() FROM default.otel_logs WHERE ${where}" 1

    # Trace structure survives the edge hop, and every stored span carries the
    # managed pipeline's identity: one identity per distinct span however
    # many readiness resends were needed.
    [ "$(_ch "SELECT DISTINCT SpanName, ParentSpanId = '' AS root, SpanKind, toString(SpanAttributes['http.method']) FROM default.otel_traces WHERE ${where} ORDER BY SpanName FORMAT CSV")" = \
      "$(printf '"transit-child",0,"Client",""\n"transit-root",1,"Server","POST"')" ]
    [ "$(_ch "SELECT countIf(match(SpanAttributes['clicksec.event_id'], '^[0-9a-f]{64}$')) = count() FROM default.otel_traces WHERE ${where}")" = "1" ]
    [ "$(_ch "SELECT uniqExact(SpanAttributes['clicksec.event_id']) FROM default.otel_traces WHERE ${where}")" = "2" ]

    # Metric types survive the edge hop, and both cumulative points stay one
    # series: HyperDX computes sum rates per
    # cityHash64(ScopeAttributes, ResourceAttributes, Attributes). Points
    # carry tenant attribution, never a per-point identity.
    [ "$(_ch "SELECT MetricName, Value FROM default.otel_metrics_gauge WHERE ${where} FORMAT CSV")" = \
      '"clicksec.transit.temperature",19.25' ]
    [ "$(_ch "SELECT MetricName, Value, IsMonotonic, AggregationTemporality FROM default.otel_metrics_sum WHERE ${where} ORDER BY TimeUnix FORMAT CSV")" = \
      "$(printf '"clicksec.transit.requests",7,true,2\n"clicksec.transit.requests",12,true,2')" ]
    [ "$(_ch "SELECT uniqExact(cityHash64(ScopeAttributes, ResourceAttributes, Attributes)) FROM default.otel_metrics_sum WHERE ${where}")" = "1" ]
    [ "$(_ch "SELECT countIf(Attributes['clicksec.team_id'] != '' AND NOT mapContains(Attributes, 'clicksec.event_id')) FROM default.otel_metrics_sum WHERE ${where}")" = "2" ]

    # A managed metric source runs on the edge too: host memory from the
    # edge's own scraper (30 s interval), attributed to the tenant, through
    # the gateway into the typed sum table.
    wait_for_rows 29000 "SELECT count() FROM default.otel_metrics_sum WHERE MetricName = 'system.memory.usage' AND Attributes['clicksec.team_id'] = '${team_id}' AND TimeUnix >= toDateTime(${started})" 1 90
    [ "$(_ch "SELECT countIf(Value > 0 AND NOT IsMonotonic) = count() FROM default.otel_metrics_sum WHERE MetricName = 'system.memory.usage' AND Attributes['clicksec.team_id'] = '${team_id}' AND TimeUnix >= toDateTime(${started})")" = "1" ]

    # The log keeps its body and identity; no span or metric was flattened
    # into the log table.
    [ "$(_ch "SELECT Body, match(LogAttributes['clicksec.event_id'], '^[0-9a-f]{64}$') FROM default.otel_logs WHERE ${where} FORMAT CSV")" = \
      '"edge transit log",1' ]
}

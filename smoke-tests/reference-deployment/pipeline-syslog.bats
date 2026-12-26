#!/usr/bin/env bats

# Exercises PIPE-02/06/07 across the live reference stack: session API model
# mutation -> shared compiler -> OpAMP -> edge syslog receiver -> gateway ->
# ClickHouse. The source is intentionally localhost-only in compose.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

_latest_edge_apply_state() {
    docker compose exec -T db mongo --quiet hyperdx --eval '
        db.agents.find({role:"edge"}, {
            _id: 0,
            currentConfigHash: 1,
            remoteConfigStatus: 1
        }).sort({lastSeen:-1}).limit(1).forEach(function (agent) {
            print(JSON.stringify({
                currentConfigHash: agent.currentConfigHash || "",
                appliedHash: agent.remoteConfigStatus && agent.remoteConfigStatus.lastRemoteConfigHash || "",
                status: agent.remoteConfigStatus && agent.remoteConfigStatus.status || ""
            }));
        });'
}

_wait_for_edge_applied_hash_change() {
    local previous_hash=$1
    local attempt=0 state="" applied_hash="" status=""
    while [ "${attempt}" -lt 180 ]; do
        state="$(_latest_edge_apply_state)"
        applied_hash="$(printf '%s' "${state}" | jq -r '.appliedHash // empty')"
        status="$(printf '%s' "${state}" | jq -r '.status // empty')"
        if [ "${status}" = "APPLIED" ] && [ -n "${applied_hash}" ] && [ "${applied_hash}" != "${previous_hash}" ]; then
            printf '%s' "${applied_hash}"
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 1
    done

    echo "❌ Error: edge did not report APPLIED with a changed config hash within 180s" >&3
    return 1
}

_wait_for_edge_syslog_inventory() {
    local attempt=0 count=""
    while [ "${attempt}" -lt 180 ]; do
        count="$(docker compose exec -T db mongo --quiet hyperdx --eval '
            print(db.agents.countDocuments({
                role: "edge",
                "componentInventory.receivers": "syslog",
                "componentInventory.hash": {$exists: true}
            }));')"
        if [ "${count}" = "1" ]; then
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 1
    done

    echo "❌ Error: edge did not persist a reported syslog capability within 180s" >&3
    return 1
}

_send_syslog_once_after_stage_ready() {
    local fixture_line=$1
    local readiness_marker=$2
    local readiness_query=$3
    local fixture_count_query=$4
    local max_attempts=${5:-60}
    local attempt=0 count="" fixture_sent=0 last_err="" query=""
    local err_file
    err_file="$(mktemp "${TMPDIR:-/tmp}/pipeline_syslog_rows.XXXXXX")"

    # APPLIED is the supervisor's remote-config outcome, not an atomic barrier
    # for the replacement receiver's TCP accept loop and exporter. Give each
    # readiness retry its own correlated payload, then send the byte-golden
    # fixture exactly once after the intended graph proves it can export. Both
    # phases share the existing 60-attempt/30-second observation budget.
    while [ "${attempt}" -lt "${max_attempts}" ]; do
        if [ "${fixture_sent}" -eq 0 ]; then
            # Deliberately use identity fields distinct from the golden record.
            # The normalized snapshot proves record-derived mappings remain on
            # their originating log instead of leaking through batch-shared
            # resource attributes.
            (printf '<34>1 2026-08-15T12:34:55.000Z clicksec-ready phase5-ready 5514 PIPE5 - %s-%s\n' \
                "${readiness_marker}" "${attempt}" > /dev/tcp/127.0.0.1/5514) 2>/dev/null || true
            query="${readiness_query}"
        else
            query="${fixture_count_query}"
        fi

        count="$(clickhouse-client --port=29000 --query="${query}" 2>"${err_file}" || true)"
        last_err="$(cat "${err_file}")"
        if [ "${fixture_sent}" -eq 0 ] && [ -n "${count}" ] && [ "${count}" -ge 1 ] 2>/dev/null; then
            if ! printf '%s\n' "${fixture_line}" > /dev/tcp/127.0.0.1/5514; then
                rm -f "${err_file}"
                echo "❌ Error: stage became visible but the one-shot golden syslog write failed" >&3
                return 1
            fi
            fixture_sent=1
        elif [ "${fixture_sent}" -eq 1 ] && [ "${count}" = "1" ]; then
            rm -f "${err_file}"
            return 0
        elif [ "${fixture_sent}" -eq 1 ] && [ -n "${count}" ] && [ "${count}" -gt 1 ] 2>/dev/null; then
            rm -f "${err_file}"
            echo "❌ Error: one-shot golden syslog write produced ${count} matching rows" >&3
            return 1
        fi
        attempt=$((attempt + 1))
        sleep 0.5
    done

    rm -f "${err_file}"
    echo "❌ Error: syslog stage readiness and one-shot fixture did not complete within $((max_attempts / 2))s" >&3
    echo "   fixture sent: ${fixture_sent}" >&3
    echo "   query: ${query}" >&3
    echo "   last observed count: '${count:-<empty>}'" >&3
    if [ -n "${last_err}" ]; then
        echo "   last clickhouse-client error: ${last_err}" >&3
    fi
    return 1
}

@test "pipeline-syslog: definition controls edge receiver and preserves the RFC5424 line byte-for-byte" {
    local api_base="http://${REF_API_HOST}:${REF_API_PORT}"
    local pipeline_request="${REF_SUITE_TMP}/pipeline-syslog-request.json"
    local pipeline_response="${REF_SUITE_TMP}/pipeline-syslog-response.json"
    local normalized_request="${REF_SUITE_TMP}/pipeline-syslog-normalized.json"
    local disabled_request="${REF_SUITE_TMP}/pipeline-syslog-disabled.json"
    local before_state before_hash create_code pipeline_id pipeline_version applied_hash normalized_hash update_code readback_code

    _wait_for_edge_syslog_inventory

    before_state="$(_latest_edge_apply_state)"
    before_hash="$(printf '%s' "${before_state}" | jq -r '.appliedHash // empty')"
    [ -n "${before_hash}" ]

    jq -n '{
        schemaVersion: 1,
        version: 1,
        name: "Reference syslog raw-preservation tracer",
        enabled: true,
        target: {role: "edge"},
        sources: [{
            name: "syslog-in",
            kind: "syslog",
            protocol: "tcp",
            format: "rfc5424",
            listenPort: 5514
        }],
        processors: [{preset: "batch-memory"}],
        routes: [{from: "syslog-in", to: "gateway"}],
        destinations: [{name: "gateway", kind: "gateway-forward"}]
    }' > "${pipeline_request}"

    create_code="$(
        curl -sS -o "${pipeline_response}" -w '%{http_code}' \
            -b "${REF_COOKIE_JAR}" \
            -X POST "${api_base}/pipelines" \
            -H 'Content-Type: application/json' \
            --data @"${pipeline_request}"
    )"
    if [ "${create_code}" != "201" ]; then
        echo "❌ Error: POST /pipelines returned ${create_code}" >&3
        return 1
    fi
    pipeline_id="$(jq -r '.id // empty' "${pipeline_response}")"
    [ -n "${pipeline_id}" ]
    pipeline_version="$(jq -r '.version // empty' "${pipeline_response}")"
    [ "${pipeline_version}" = "1" ]

    applied_hash="$(_wait_for_edge_applied_hash_change "${before_hash}")"
    [ -n "${applied_hash}" ]

    local fixture_line
    fixture_line='<34>1 2026-08-15T12:34:56.000Z clicksec-edge phase5 5514 PIPE5 - clicksec-phase5-raw-preservation'
    local raw_readiness_marker
    raw_readiness_marker="clicksec-phase5-ready-${pipeline_id}-raw"
    _send_syslog_once_after_stage_ready \
        "${fixture_line}" \
        "${raw_readiness_marker}" \
        "SELECT count() FROM default.otel_logs WHERE startsWith(LogAttributes['message'], '${raw_readiness_marker}-')" \
        "SELECT count() FROM default.otel_logs WHERE LogAttributes['message'] = 'clicksec-phase5-raw-preservation'" \
        60
    assert_ref_data 'data/pipeline-syslog/raw-preservation'

    jq --argjson expected_version "${pipeline_version}" \
        '.version = $expected_version | .name = "Reference syslog normalized tracer" | .processors += [{preset: "semconv/syslog"}, {preset: "ecs/base-v1"}]' \
        "${pipeline_request}" > "${normalized_request}"
    update_code="$(
        curl -sS -o "${pipeline_response}" -w '%{http_code}' \
            -b "${REF_COOKIE_JAR}" \
            -X PUT "${api_base}/pipelines/${pipeline_id}" \
            -H 'Content-Type: application/json' \
            --data @"${normalized_request}"
    )"
    if [ "${update_code}" != "200" ]; then
        echo "❌ Error: normalized PUT /pipelines/${pipeline_id} returned ${update_code}" >&3
        return 1
    fi
    pipeline_version="$(jq -r '.version // empty' "${pipeline_response}")"
    [ "${pipeline_version}" = "2" ]
    normalized_hash="$(_wait_for_edge_applied_hash_change "${applied_hash}")"
    [ -n "${normalized_hash}" ]

    # Re-send the identical RFC5424 bytes. The normalized row is selected by
    # its additive ECS marker, leaving the preset-less raw assertion above
    # independent and unchanged.
    local normalized_readiness_marker
    normalized_readiness_marker="clicksec-phase5-ready-${pipeline_id}-normalized"
    _send_syslog_once_after_stage_ready \
        "${fixture_line}" \
        "${normalized_readiness_marker}" \
        "SELECT count() FROM default.otel_logs WHERE startsWith(LogAttributes['message'], '${normalized_readiness_marker}-') AND LogAttributes['ecs.version'] = '9.4.0'" \
        "SELECT count() FROM default.otel_logs WHERE LogAttributes['message'] = 'clicksec-phase5-raw-preservation' AND LogAttributes['ecs.version'] = '9.4.0'" \
        60
    assert_ref_data 'data/pipeline-syslog/normalized'

    jq --argjson expected_version "${pipeline_version}" \
        '.version = $expected_version | .enabled = false' \
        "${normalized_request}" > "${disabled_request}"
    update_code="$(
        curl -sS -o "${pipeline_response}" -w '%{http_code}' \
            -b "${REF_COOKIE_JAR}" \
            -X PUT "${api_base}/pipelines/${pipeline_id}" \
            -H 'Content-Type: application/json' \
            --data @"${disabled_request}"
    )"
    if [ "${update_code}" != "409" ]; then
        echo "❌ Error: final PUT /pipelines/${pipeline_id} returned ${update_code}, expected drain-required 409" >&3
        return 1
    fi
    [ "$(jq -r '.message // empty' "${pipeline_response}")" = "Backlog-changing pipeline mutation is unavailable in v1" ]
    [ "$(jq -r '.reason // empty' "${pipeline_response}")" = "phase8-drain-required" ]

    # Queue telemetry is visibility only in v1. The disable requires the Phase
    # 8 drain workflow and must leave the live version-2 definition enabled.
    readback_code="$(
        curl -sS -o "${pipeline_response}" -w '%{http_code}' \
            -b "${REF_COOKIE_JAR}" \
            "${api_base}/pipelines/${pipeline_id}"
    )"
    [ "${readback_code}" = "200" ]
    [ "$(jq -r '.version // empty' "${pipeline_response}")" = "2" ]
    [ "$(jq -r '.enabled' "${pipeline_response}")" = "true" ]
}

_product_count() {
    # Counts through the product's authenticated search path: the session
    # cookie, the team's own connection and /clickhouse-proxy, exactly as the
    # search UI queries. Not a direct ClickHouse read.
    local connection_id=$1 query=$2
    # text/plain, as the product's ClickHouse web client sends it: curl's
    # default form encoding is consumed by the API body parser, leaving
    # ClickHouse an empty query.
    curl -sS -b "${REF_COOKIE_JAR}" \
        -H "x-hyperdx-connection-id: ${connection_id}" \
        -H 'Content-Type: text/plain' \
        -X POST --data-binary "${query} FORMAT JSON" \
        "http://${REF_API_HOST}:${REF_API_PORT}/clickhouse-proxy/" |
        jq -r '.data[0].c // empty'
}

@test "pipeline-syslog: an applied filter/enrich/redact update shapes a continuous stream that is searchable in the product" {
    local api_base="http://${REF_API_HOST}:${REF_API_PORT}"
    local list="${REF_SUITE_TMP}/pipeline-syslog-list.json"
    local request="${REF_SUITE_TMP}/pipeline-syslog-processing.json"
    local response="${REF_SUITE_TMP}/pipeline-syslog-processing-response.json"
    local pipeline_id version before_hash applied_hash code

    # Continue from the live version-2 tracer the previous test left enabled.
    curl -sS -o "${list}" -b "${REF_COOKIE_JAR}" "${api_base}/pipelines"
    pipeline_id="$(jq -r '.[] | select(.name == "Reference syslog normalized tracer") | .id' "${list}")"
    [ -n "${pipeline_id}" ]
    version="$(jq -r --arg id "${pipeline_id}" '.[] | select(.id == $id) | .version' "${list}")"
    before_hash="$(_latest_edge_apply_state | jq -r '.appliedHash // empty')"
    [ -n "${before_hash}" ]

    jq --arg id "${pipeline_id}" '.[] | select(.id == $id)
        | del(.id, .createdAt, .updatedAt)
        | .name = "Reference syslog processing tracer"
        | .processors += [
            {preset: "filter/drop", scope: "record", attribute: "appname", values: ["noisy-probe"]},
            {preset: "enrich/static", attributes: [{key: "site", value: "ref-lab"}]},
            {preset: "redact/sensitive", valueClasses: ["email"]}
          ]' "${list}" > "${request}"
    code="$(curl -sS -o "${response}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
        -X PUT "${api_base}/pipelines/${pipeline_id}" \
        -H 'Content-Type: application/json' --data @"${request}")"
    if [ "${code}" != "200" ]; then
        echo "❌ processing PUT returned ${code}: $(cat "${response}")" >&3
        return 1
    fi
    [ "$(jq -r '.version' "${response}")" = "$((version + 1))" ]
    applied_hash="$(_wait_for_edge_applied_hash_change "${before_hash}")"
    [ -n "${applied_hash}" ]

    # Stage readiness, as the raw test does: the new graph is live once an
    # enriched readiness line is visible.
    local run="stream-${pipeline_id}-$$" attempt=0 ready=""
    while [ "${attempt}" -lt 60 ]; do
        (printf '<34>1 2026-09-23T12:00:00.000Z clicksec-edge ready 5514 PIPE5 - %s-ready-%s\n' \
            "${run}" "${attempt}" > /dev/tcp/127.0.0.1/5514) 2>/dev/null || true
        ready="$(clickhouse-client --port=29000 --query="SELECT count() FROM default.otel_logs WHERE startsWith(LogAttributes['message'], '${run}-ready-') AND LogAttributes['site'] = 'ref-lab'" 2>/dev/null || true)"
        [ -n "${ready}" ] && [ "${ready}" -ge 1 ] 2>/dev/null && break
        attempt=$((attempt + 1))
        sleep 0.5
    done
    [ -n "${ready}" ] && [ "${ready}" -ge 1 ]

    # A continuous stream: 30 lines over ~9s. Every third is from the noisy
    # probe the filter drops; line 10 carries an email the redaction masks.
    local i appname message kept=0 dropped=0
    for i in $(seq 1 30); do
        if [ $((i % 3)) -eq 0 ]; then
            appname=noisy-probe
            dropped=$((dropped + 1))
        else
            appname=stream-app
            kept=$((kept + 1))
        fi
        message="${run}-${i}"
        [ "${i}" -eq 10 ] && message="${run}-${i} contact ops@example.com"
        printf '<34>1 2026-09-23T12:00:%02d.000Z clicksec-edge %s 5514 PIPE5 - %s\n' \
            "${i}" "${appname}" "${message}" > /dev/tcp/127.0.0.1/5514
        sleep 0.3
    done

    local seen="" wait=0
    until [ "${wait}" -ge 60 ]; do
        seen="$(clickhouse-client --port=29000 --query="SELECT count() FROM default.otel_logs WHERE startsWith(LogAttributes['message'], '${run}-') AND NOT startsWith(LogAttributes['message'], '${run}-ready-')")"
        [ "${seen}" -ge "${kept}" ] && break
        wait=$((wait + 1))
        sleep 1
    done
    # Allow any straggler to land before asserting exact counts.
    sleep 5
    local where="startsWith(LogAttributes['message'], '${run}-') AND NOT startsWith(LogAttributes['message'], '${run}-ready-')"
    echo "# stream: sent ${kept} kept + ${dropped} filtered" >&3
    [ "$(clickhouse-client --port=29000 --query="SELECT count() FROM default.otel_logs WHERE ${where}")" = "${kept}" ]
    [ "$(clickhouse-client --port=29000 --query="SELECT count() FROM default.otel_logs WHERE ${where} AND LogAttributes['appname'] = 'noisy-probe'")" = "0" ]
    [ "$(clickhouse-client --port=29000 --query="SELECT countIf(LogAttributes['site'] = 'ref-lab') FROM default.otel_logs WHERE ${where}")" = "${kept}" ]
    [ "$(clickhouse-client --port=29000 --query="SELECT countIf(length(LogAttributes['clicksec.event_id']) = 64) FROM default.otel_logs WHERE ${where}")" = "${kept}" ]
    [ "$(clickhouse-client --port=29000 --query="SELECT uniqExact(LogAttributes['clicksec.event_id']) FROM default.otel_logs WHERE ${where}")" = "${kept}" ]

    # Redaction masked the email in the raw body; an unredacted line keeps
    # its exact bytes.
    [ "$(clickhouse-client --port=29000 --query="SELECT Body FROM default.otel_logs WHERE LogAttributes['message'] LIKE '${run}-10 %'")" = \
      "<34>1 2026-09-23T12:00:10.000Z clicksec-edge stream-app 5514 PIPE5 - ${run}-10 contact ****" ]
    [ "$(clickhouse-client --port=29000 --query="SELECT Body FROM default.otel_logs WHERE LogAttributes['message'] = '${run}-11'")" = \
      "<34>1 2026-09-23T12:00:11.000Z clicksec-edge stream-app 5514 PIPE5 - ${run}-11" ]

    # The same rows are searchable through the product's own query path.
    local connection_id
    connection_id="$(curl -sS -b "${REF_COOKIE_JAR}" "${api_base}/connections" | jq -r '.[0] | (.id // ._id // empty)')"
    [ -n "${connection_id}" ]
    [ "$(_product_count "${connection_id}" "SELECT count() AS c FROM default.otel_logs WHERE ${where} AND LogAttributes['site'] = 'ref-lab'")" = "${kept}" ]

    # Hand the stream to the browser acceptance below.
    printf 'STREAM_MARKER=%s\nSTREAM_KEPT=%s\n' "${run}" "${kept}" \
        > "${REF_SUITE_TMP}/pipeline-syslog-stream.env"
}

@test "pipeline-syslog: the applied stream is found through the browser search UI" {
    local stream="${REF_SUITE_TMP}/pipeline-syslog-stream.env"
    [ -f "${stream}" ] || skip "the continuous stream test did not complete"
    local repo_root app_dir base_url marker kept
    repo_root="$(git rev-parse --show-toplevel)"
    app_dir="${repo_root}/packages/app"
    if ! (cd "${app_dir}" && npx --no-install playwright --version >/dev/null 2>&1); then
        skip "Playwright is not installed (cd packages/app && yarn playwright install chromium); a skip is not a pass"
    fi
    base_url="$(docker compose config --format json | jq -r '.services.app.environment.FRONTEND_URL')"
    marker="$(sed -n 's/^STREAM_MARKER=//p' "${stream}")"
    kept="$(sed -n 's/^STREAM_KEPT=//p' "${stream}")"

    # Unmocked: the operator's login, search bar and result count on the live
    # reference app, over rows the applied pipeline wrote. The stream's
    # syslog timestamps are fixed at 2026-09-23T12:00:01..30Z.
    (cd "${app_dir}" &&
        CLICKSEC_REFERENCE_BASE_URL="${base_url}" \
        CLICKSEC_REFERENCE_OUTPUT_DIR="${REF_SUITE_TMP}/browser-search" \
        CLICKSEC_REFERENCE_EMAIL='smoke@reference.clicksec.test' \
        CLICKSEC_REFERENCE_PASSWORD='ClickSec-Smoke-2026!' \
        CLICKSEC_REFERENCE_STREAM_MARKER="${marker}" \
        CLICKSEC_REFERENCE_STREAM_KEPT="${kept}" \
        CLICKSEC_REFERENCE_STREAM_FROM_MS="$(date -u -d '2026-09-23T11:59:00Z' +%s)000" \
        CLICKSEC_REFERENCE_STREAM_TO_MS="$(date -u -d '2026-09-23T12:01:00Z' +%s)000" \
        npx --no-install playwright test \
            --config=tests/e2e/reference/playwright.reference.config.ts) >&3 2>&1
}

#!/usr/bin/env bats

# Phase 9 reference-stack smoke test (D-A17 closure gate).
#
# Proves the Phase 9 surfaces exist and behave truthfully on the real reference
# deployment, not just under jest: detection version history, rule-driven
# suppression CRUD, side-effect-free detection preview, and investigation cases
# with an honestly-degrading timeline.
#
# Deliberately narrow. Notification delivery and the suppression decision are
# covered by integration tests; what is proven here is that the routes are
# mounted, authenticated, tenant-scoped and self-consistent in a real stack.
#
# Runs under CLICKSEC_SMOKE_SCOPE=api (see docs/clicksec/smoke-test-scopes.md):
# a booted reference stack with a registered session, but no collector
# enrolment. This suite asserts nothing about the fleet, OpAMP, ingestion or the
# lake, so it does not need that setup — and no run of this file may be used to
# claim any of those properties.

load 'test_helpers/utilities.bash'

_api_base() {
    printf 'http://%s:%s' "${REF_API_HOST}" "${REF_API_PORT}"
}

_api() {
    local method=$1 path=$2 body=$3 output=$4
    local args=(-sS -o "${output}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" -X "${method}")
    if [ -n "${body}" ]; then
        args+=(-H 'Content-Type: application/json' --data "${body}")
    fi
    curl "${args[@]}" "$(_api_base)${path}"
}

setup_file() {
    ref_wait_api "$(_api_base)/health" 180
    export SA_TMP="$(mktemp -d "${TMPDIR:-/tmp}/clicksec-security-analytics.XXXXXX")"
}

teardown_file() {
    [ -n "${SA_TMP:-}" ] && rm -rf "${SA_TMP}"
}

@test "security-analytics: cases, suppression rules and preview require authentication" {
    local code
    for path in /cases /suppression-rules; do
        code="$(curl -sS -o /dev/null -w '%{http_code}' "$(_api_base)${path}")"
        [ "${code}" = "401" ]
    done
    code="$(
        curl -sS -o /dev/null -w '%{http_code}' -X POST \
            -H 'Content-Type: application/json' \
            --data '{"detection":{"threshold":1,"thresholdType":"above","interval":"5m"},"windows":[]}' \
            "$(_api_base)/alerts/preview"
    )"
    [ "${code}" = "401" ]
}

@test "security-analytics: detection preview evaluates fixture events without side effects" {
    local code before after
    before="$(_api GET /cases '' "${SA_TMP}/cases-before.json")"
    [ "${before}" = "200" ]

    code="$(
        _api POST /alerts/preview \
            '{"detection":{"threshold":2,"thresholdType":"above","interval":"5m"},"events":[{"timestamp":"2026-09-09T10:00:01Z"},{"timestamp":"2026-09-09T10:00:02Z"},{"timestamp":"2026-09-09T10:00:03Z"}]}' \
            "${SA_TMP}/preview.json"
    )"
    [ "${code}" = "200" ]
    # Three events in one 5m bucket, threshold 2 → one firing window.
    [ "$(jq -r '.data.windows | length' "${SA_TMP}/preview.json")" = "1" ]
    [ "$(jq -r '.data.windows[0].value' "${SA_TMP}/preview.json")" = "3" ]
    [ "$(jq -r '.data.wouldFireCount' "${SA_TMP}/preview.json")" = "1" ]

    # An empty fixture set must report evaluated-nothing, never a pass.
    code="$(
        _api POST /alerts/preview \
            '{"detection":{"threshold":2,"thresholdType":"above","interval":"5m"},"events":[]}' \
            "${SA_TMP}/preview-empty.json"
    )"
    [ "${code}" = "200" ]
    [ "$(jq -r '.data.evaluated' "${SA_TMP}/preview-empty.json")" = "0" ]
    [ "$(jq -r '.data.wouldFireCount' "${SA_TMP}/preview-empty.json")" = "0" ]

    # Preview created nothing.
    after="$(_api GET /cases '' "${SA_TMP}/cases-after.json")"
    [ "${after}" = "200" ]
    [ "$(jq -r '.data | length' "${SA_TMP}/cases-before.json")" = "$(jq -r '.data | length' "${SA_TMP}/cases-after.json")" ]
}

@test "security-analytics: preview rejects an out-of-bounds request instead of truncating" {
    local code
    code="$(
        _api POST /alerts/preview \
            '{"detection":{"threshold":1,"thresholdType":"above","interval":"5m"}}' \
            "${SA_TMP}/preview-bad.json"
    )"
    [ "${code}" = "400" ]
}

@test "security-analytics: a case records evidence and reports an unresolvable timeline as partial" {
    local code case_id source_id
    code="$(_api POST /cases '{"name":"Smoke investigation"}' "${SA_TMP}/case.json")"
    [ "${code}" = "200" ]
    case_id="$(jq -r '.data._id' "${SA_TMP}/case.json")"
    [ -n "${case_id}" ] && [ "${case_id}" != "null" ]

    # A REAL, team-owned source: evidence pointing at a foreign or unknown
    # source is rejected 404 by design, so the reference must be real. The
    # EVENT is the thing that does not exist, which is what makes the timeline
    # legitimately unresolvable.
    local conn_code conn_id
    conn_code="$(
        _api POST /connections \
            "{\"name\":\"Smoke analytics connection\",\"host\":\"http://ch-server:8123\",\"username\":\"default\",\"password\":\"${CLICKSEC_CLICKHOUSE_PASSWORD}\"}" \
            "${SA_TMP}/connection.json"
    )"
    [ "${conn_code}" = "200" ]
    conn_id="$(jq -r '.id // ._id' "${SA_TMP}/connection.json")"
    [ -n "${conn_id}" ] && [ "${conn_id}" != "null" ]

    code="$(
        _api POST /sources \
            "{\"kind\":\"log\",\"name\":\"Smoke analytics logs\",\"connection\":\"${conn_id}\",\"from\":{\"databaseName\":\"default\",\"tableName\":\"otel_logs\"},\"timestampValueExpression\":\"Timestamp\"}" \
            "${SA_TMP}/source.json"
    )"
    [ "${code}" = "200" ]
    source_id="$(jq -r '.id // ._id' "${SA_TMP}/source.json")"
    [ -n "${source_id}" ] && [ "${source_id}" != "null" ]
    code="$(
        _api POST "/cases/${case_id}/evidence" \
            "{\"sourceId\":\"${source_id}\",\"eventId\":\"smoke-event-1\"}" \
            "${SA_TMP}/evidence.json"
    )"
    [ "${code}" = "200" ]

    # Idempotent: adding the same evidence twice leaves one entry.
    code="$(
        _api POST "/cases/${case_id}/evidence" \
            "{\"sourceId\":\"${source_id}\",\"eventId\":\"smoke-event-1\"}" \
            "${SA_TMP}/evidence2.json"
    )"
    [ "${code}" = "200" ]
    [ "$(jq -r '.data.evidence | length' "${SA_TMP}/evidence2.json")" = "1" ]

    code="$(_api GET "/cases/${case_id}/timeline" '' "${SA_TMP}/timeline.json")"
    [ "${code}" = "200" ]
    # The reference stack does not wire a live evidence resolver, so the entry
    # must be RETAINED and reported unavailable — never silently dropped, and
    # never presented as an empty but complete timeline.
    [ "$(jq -r '.data.total' "${SA_TMP}/timeline.json")" = "1" ]
    [ "$(jq -r '.data.resolved' "${SA_TMP}/timeline.json")" = "0" ]
    [ "$(jq -r '.data.unavailable' "${SA_TMP}/timeline.json")" = "1" ]
    [ "$(jq -r '.data.partial' "${SA_TMP}/timeline.json")" = "true" ]
    [ "$(jq -r '.data.entries | length' "${SA_TMP}/timeline.json")" = "1" ]
    [ "$(jq -r '.data.entries[0].available' "${SA_TMP}/timeline.json")" = "false" ]

    # Export keeps the unavailable marker so a re-read reproduces the set.
    code="$(_api GET "/cases/${case_id}/export" '' "${SA_TMP}/export.json")"
    [ "${code}" = "200" ]
    [ "$(jq -r '.data.format' "${SA_TMP}/export.json")" = "clicksec.case-export.v1" ]
    [ "$(jq -r '.data.partial' "${SA_TMP}/export.json")" = "true" ]
    [ "$(jq -r '.data.entries | length' "${SA_TMP}/export.json")" = "1" ]

    _api DELETE "/cases/${case_id}" '' "${SA_TMP}/case-delete.json"
}

@test "security-analytics: a suppression rule cannot attach to a nonexistent detection" {
    local code
    code="$(
        _api POST /suppression-rules \
            '{"alertId":"000000000000000000000abc","name":"Smoke rule","windowMinutes":30}' \
            "${SA_TMP}/rule-404.json"
    )"
    [ "${code}" = "404" ]

    # An unbounded window is rejected at the API.
    code="$(
        _api POST /suppression-rules \
            '{"alertId":"000000000000000000000abc","name":"Smoke rule","windowMinutes":0}' \
            "${SA_TMP}/rule-400.json"
    )"
    [ "${code}" = "400" ]
}

@test "security-analytics: detection version history is exposed and 404s for an unknown detection" {
    local code
    code="$(_api GET "/alerts/000000000000000000000abc/versions" '' "${SA_TMP}/versions-404.json")"
    [ "${code}" = "404" ]
}

#!/usr/bin/env bats

# Exercises C04 preview end to end on the live reference stack: session API ->
# shared compiler (preview mode) -> authenticated dispatch -> the isolated
# clicksec-preview-runner -> the pinned Collector executing the fixtures ->
# captured, diffed result. Nothing here is mocked or intercepted.
#
# Requires the opt-in preview profile and a runner credential:
#   COMPOSE_PROFILES=preview \
#   CLICKSEC_PREVIEW_RUNNER_AUTH_FILE=<0400 file, 32-256 chars [A-Za-z0-9_-]> \
#   CLICKSEC_SMOKE_SCOPE=api bats pipeline-preview.bats
# Without a running runner the tests are skipped and say why; a skip is not a
# pass and is not evidence that preview works.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

setup_file() {
    export PREVIEW_TMP
    PREVIEW_TMP="$(mktemp -d "${TMPDIR:-/tmp}/pipeline-preview.XXXXXX")"
}

teardown_file() {
    rm -rf "${PREVIEW_TMP}"
}

_api_base() {
    printf 'http://%s:%s' "${REF_API_HOST}" "${REF_API_PORT}"
}

_runner_running() {
    [ "$(docker compose ps --status running --services 2>/dev/null |
        grep -cx clicksec-preview-runner)" = "1" ]
}

_require_runner() {
    if ! _runner_running; then
        skip "preview profile is not running (set COMPOSE_PROFILES=preview and CLICKSEC_PREVIEW_RUNNER_AUTH_FILE)"
    fi
}

# Creates a disabled pipeline so no OpAMP rollout is triggered; preview
# compiles the saved definition, not the fleet state.
_create_pipeline() {
    local body=$1 out=$2 code
    code="$(curl -sS -o "${out}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
        -X POST "$(_api_base)/pipelines" \
        -H 'Content-Type: application/json' --data "${body}")"
    if [ "${code}" != "201" ]; then
        echo "❌ POST /pipelines returned ${code}: $(cat "${out}")" >&3
        return 1
    fi
    jq -r '.id' "${out}"
}

_preview() {
    local id=$1 body=$2 out=$3
    curl -sS -o "${out}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
        -X POST "$(_api_base)/pipelines/${id}/preview" \
        -H 'Content-Type: application/json' --data "${body}"
}

_syslog_definition() {
    local name=$1
    jq -cn --arg name "${name}" '{
        schemaVersion: 1, version: 1, name: $name, enabled: false,
        target: {role: "edge"},
        sources: [{name: "syslog-in", kind: "syslog", protocol: "tcp",
                   format: "rfc5424", listenPort: 5514}],
        processors: [{preset: "batch-memory"}, {preset: "semconv/syslog"},
                     {preset: "ecs/base-v1"}],
        routes: [{from: "syslog-in", to: "gateway"}],
        destinations: [{name: "gateway", kind: "gateway-forward"}]
    }'
}

@test "pipeline-preview: preview requires an authenticated session" {
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' \
        -X POST "$(_api_base)/pipelines/000000000000000000000000/preview" \
        -H 'Content-Type: application/json' \
        --data '{"schemaVersion":1,"fixtures":[{"id":"a","body":"x"}]}')"
    [ "${code}" = "401" ]
}

@test "pipeline-preview: the pinned Collector executes fixtures and preserves the raw body" {
    _require_runner
    local id code out="${PREVIEW_TMP}/success.json"
    id="$(_create_pipeline "$(_syslog_definition "preview-success-$$")" \
        "${PREVIEW_TMP}/create-success.json")"
    [ -n "${id}" ]

    code="$(_preview "${id}" '{"schemaVersion":1,"fixtures":[
        {"id":"auth-1","body":"<34>1 2026-09-23T10:00:00Z edge-1 sshd 42 - - accepted publickey","attributes":{"hostname":"edge-1","appname":"sshd"}},
        {"id":"auth-2","body":"session opened for user ops","attributes":{"hostname":"edge-2","appname":"sudo"}}
    ]}' "${out}")"
    if [ "${code}" != "200" ]; then
        echo "❌ preview returned ${code}: $(cat "${out}")" >&3
        return 1
    fi
    # The runner reports the Collector it actually executed.
    [ "$(jq -r '.collectorVersion' "${out}")" = "v0.167.0" ]
    [ "$(jq -r '.definitionHash | test("^[a-f0-9]{64}$")' "${out}")" = "true" ]
    [ "$(jq -cS '.summary' "${out}")" = '{"dropped":0,"kept":2,"received":2}' ]
    # Normalization is additive: ECS fields appear, the raw body is unchanged.
    [ "$(jq -r '.results[0].after.attributes["ecs.version"]' "${out}")" = "9.4.0" ]
    [ "$(jq -r '.results[0].after.body' "${out}")" = "<34>1 2026-09-23T10:00:00Z edge-1 sshd 42 - - accepted publickey" ]
    [ "$(jq -r '.results[1].after.body' "${out}")" = "session opened for user ops" ]
    [ "$(jq -r '[.results[].diff[] | select(.path == "/body")] | length' "${out}")" = "0" ]
    [ "$(jq -r '.results[0].diff | length > 0' "${out}")" = "true" ]
}

@test "pipeline-preview: a metrics pipeline is refused as unsupported, not simulated" {
    _require_runner
    local id code out="${PREVIEW_TMP}/metrics.json"
    id="$(_create_pipeline "$(jq -cn --arg name "preview-metrics-$$" '{
        schemaVersion: 1, version: 1, name: $name, enabled: false,
        target: {role: "edge"},
        sources: [{name: "host", kind: "hostmetrics", scrapers: ["cpu"]}],
        processors: [],
        routes: [{from: "host", to: "gateway"}],
        destinations: [{name: "gateway", kind: "gateway-forward"}]
    }')" "${PREVIEW_TMP}/create-metrics.json")"
    code="$(_preview "${id}" '{"schemaVersion":1,"fixtures":[{"id":"m","body":"x"}]}' "${out}")"
    [ "${code}" = "400" ]
    [ "$(jq -r '.code' "${out}")" = "unsupported_component" ]
}

@test "pipeline-preview: invalid fixtures are rejected before any execution" {
    _require_runner
    local id code out="${PREVIEW_TMP}/invalid.json"
    id="$(_create_pipeline "$(_syslog_definition "preview-invalid-$$")" \
        "${PREVIEW_TMP}/create-invalid.json")"
    code="$(_preview "${id}" '{"schemaVersion":1,"fixtures":[{"id":"dup","body":"a"},{"id":"dup","body":"b"}]}' "${out}")"
    [ "${code}" = "400" ]
    [ "$(jq -r '.code' "${out}")" = "invalid_request" ]
}

@test "pipeline-preview: an unknown pipeline id is not found for this team" {
    _require_runner
    local code
    code="$(_preview 000000000000000000000000 \
        '{"schemaVersion":1,"fixtures":[{"id":"a","body":"x"}]}' "${PREVIEW_TMP}/missing.json")"
    [ "${code}" = "404" ]
}

@test "pipeline-preview: a stopped runner is reported as unavailable, then recovers" {
    _require_runner
    local id code out="${PREVIEW_TMP}/outage.json"
    id="$(_create_pipeline "$(_syslog_definition "preview-outage-$$")" \
        "${PREVIEW_TMP}/create-outage.json")"
    docker compose stop clicksec-preview-runner >/dev/null 2>&1
    code="$(_preview "${id}" '{"schemaVersion":1,"fixtures":[{"id":"a","body":"x"}]}' "${out}")"
    docker compose start clicksec-preview-runner >/dev/null 2>&1
    [ "${code}" = "503" ]
    [ "$(jq -r '.code' "${out}")" = "runner_unavailable" ]

    local attempt=0
    until [ "${attempt}" -ge 30 ]; do
        code="$(_preview "${id}" '{"schemaVersion":1,"fixtures":[{"id":"a","body":"x"}]}' "${out}")"
        [ "${code}" = "200" ] && break
        attempt=$((attempt + 1))
        sleep 1
    done
    [ "${code}" = "200" ]
    [ "$(jq -r '.summary.kept' "${out}")" = "1" ]
}

#!/usr/bin/env bats

# C05 processing through real preview: each typed filter/sample/redact/enrich
# processor is authored through the session API, compiled by the shared
# compiler, admitted by the isolated runner and executed by the pinned
# Collector. Assertions are on what the Collector actually did to fixtures.
#
# Requires the preview profile; see pipeline-preview.bats for the invocation.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

setup_file() {
    export PROCESSING_TMP
    PROCESSING_TMP="$(mktemp -d "${TMPDIR:-/tmp}/pipeline-processing.XXXXXX")"
}

teardown_file() {
    rm -rf "${PROCESSING_TMP}"
}

_api_base() {
    printf 'http://%s:%s' "${REF_API_HOST}" "${REF_API_PORT}"
}

_require_runner() {
    if [ "$(docker compose ps --status running --services 2>/dev/null |
        grep -cx clicksec-preview-runner)" != "1" ]; then
        skip "preview profile is not running (set COMPOSE_PROFILES=preview and CLICKSEC_PREVIEW_RUNNER_AUTH_FILE)"
    fi
}

# Creates a disabled filelog pipeline carrying the given processors and prints
# its id. Disabled, so no fleet rollout happens; preview compiles the saved
# definition.
_create_with_processors() {
    local name=$1 processors=$2 out="${PROCESSING_TMP}/create-${1}.json" code
    code="$(jq -cn --arg name "${name}-$$" --argjson processors "${processors}" '{
        schemaVersion: 1, version: 1, name: $name, enabled: false,
        target: {role: "edge"},
        sources: [{name: "file-in", kind: "filelog", include: ["/var/log/app.log"]}],
        processors: $processors,
        routes: [{from: "file-in", to: "gateway"}],
        destinations: [{name: "gateway", kind: "gateway-forward"}]
    }' | curl -sS -o "${out}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
        -X POST "$(_api_base)/pipelines" \
        -H 'Content-Type: application/json' --data @-)"
    if [ "${code}" != "201" ]; then
        echo "❌ POST /pipelines returned ${code}: $(cat "${out}")" >&3
        return 1
    fi
    jq -r '.id' "${out}"
}

_preview() {
    local id=$1 fixtures=$2 out=$3 code
    code="$(jq -cn --argjson fixtures "${fixtures}" '{schemaVersion: 1, fixtures: $fixtures}' |
        curl -sS -o "${out}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
            -X POST "$(_api_base)/pipelines/${id}/preview" \
            -H 'Content-Type: application/json' --data @-)"
    if [ "${code}" != "200" ]; then
        echo "❌ preview returned ${code}: $(cat "${out}")" >&3
        return 1
    fi
    [ "$(jq -r '.collectorVersion' "${out}")" = "v0.167.0" ]
}

_status() {
    jq -r --arg id "$2" '.results[] | select(.id == $id) | .status' "$1"
}

_after_attr() {
    jq -r --arg id "$2" --arg key "$3" \
        '.results[] | select(.id == $id) | .after.attributes[$key] // "<absent>"' "$1"
}

@test "pipeline-processing: filter/drop removes only exact attribute matches" {
    _require_runner
    local id out="${PROCESSING_TMP}/filter.json"
    id="$(_create_with_processors filter '[
        {"preset":"filter/drop","scope":"record","attribute":"appname","values":["healthcheck","kube-probe"]}
    ]')"
    _preview "${id}" '[
        {"id":"hc","body":"GET /health 200","attributes":{"appname":"healthcheck"}},
        {"id":"probe","body":"probe ok","attributes":{"appname":"kube-probe"}},
        {"id":"near","body":"not exact","attributes":{"appname":"healthcheck-2"}},
        {"id":"ssh","body":"accepted publickey","attributes":{"appname":"sshd"}},
        {"id":"none","body":"no appname attribute"}
    ]' "${out}"
    [ "$(_status "${out}" hc)" = "dropped" ]
    [ "$(_status "${out}" probe)" = "dropped" ]
    [ "$(_status "${out}" near)" = "kept" ]
    [ "$(_status "${out}" ssh)" = "kept" ]
    [ "$(_status "${out}" none)" = "kept" ]
    [ "$(jq -cS '.summary' "${out}")" = '{"dropped":2,"kept":3,"received":5}' ]
    # A kept record's body is untouched by filtering.
    [ "$(jq -r '.results[] | select(.id == "ssh") | .after.body' "${out}")" = "accepted publickey" ]
}

@test "pipeline-processing: sample/probabilistic keeps a keyed share and fails open without the key" {
    _require_runner
    local id out="${PROCESSING_TMP}/sample.json" fixtures
    id="$(_create_with_processors sample '[
        {"preset":"sample/probabilistic","percentage":50,"keyAttribute":"hostname"}
    ]')"
    fixtures="$(jq -cn '[range(0; 24) | {id: "h\(.)", body: "event \(.)", attributes: {hostname: "host-\(.)"}}]
        + [{id: "nokey", body: "no hostname attribute"}]')"
    _preview "${id}" "${fixtures}" "${out}"
    local kept dropped
    kept="$(jq -r '[.results[] | select(.id != "nokey" and .status == "kept")] | length' "${out}")"
    dropped="$(jq -r '[.results[] | select(.status == "dropped")] | length' "${out}")"
    echo "# sample: kept ${kept}/24 keyed, dropped ${dropped}" >&3
    [ "${kept}" -ge 1 ]
    [ "${dropped}" -ge 1 ]
    [ "$(_status "${out}" nokey)" = "kept" ]

    # Deterministic: the same fixtures produce the same decisions.
    _preview "${id}" "${fixtures}" "${PROCESSING_TMP}/sample-2.json"
    [ "$(jq -c '[.results[] | .status]' "${out}")" = \
      "$(jq -c '[.results[] | .status]' "${PROCESSING_TMP}/sample-2.json")" ]
}

@test "pipeline-processing: redact/sensitive masks chosen keys and classes and nothing else" {
    _require_runner
    local id out="${PROCESSING_TMP}/redact.json"
    id="$(_create_with_processors redact '[
        {"preset":"redact/sensitive","attributeKeys":["password"],"valueClasses":["email"]}
    ]')"
    _preview "${id}" '[
        {"id":"r1","body":"reset requested by ops@example.com from 10.0.0.5","attributes":{"password":"hunter2","user":"ops","note":"mail ops@example.com"}}
    ]' "${out}"
    [ "$(_status "${out}" r1)" = "kept" ]
    [ "$(_after_attr "${out}" r1 password)" = "****" ]
    [ "$(_after_attr "${out}" r1 user)" = "ops" ]
    [ "$(_after_attr "${out}" r1 note)" = "mail ****" ]
    # Value classes apply to the body too; the UI states this.
    [ "$(jq -r '.results[0].after.body' "${out}")" = "reset requested by **** from 10.0.0.5" ]
}

@test "pipeline-processing: enrich/static inserts constants without overwriting" {
    _require_runner
    local id out="${PROCESSING_TMP}/enrich.json"
    id="$(_create_with_processors enrich '[
        {"preset":"enrich/static","attributes":[{"key":"site","value":"lon-1"},{"key":"deployment.environment","value":"production"}]}
    ]')"
    _preview "${id}" '[
        {"id":"plain","body":"a"},
        {"id":"native","body":"b","attributes":{"site":"native-site"}}
    ]' "${out}"
    [ "$(_after_attr "${out}" plain site)" = "lon-1" ]
    [ "$(_after_attr "${out}" plain deployment.environment)" = "production" ]
    [ "$(_after_attr "${out}" native site)" = "native-site" ]
    [ "$(jq -r '.results[] | select(.id == "plain") | .after.body' "${out}")" = "a" ]
}

@test "pipeline-processing: processors run in authored order on the real Collector" {
    _require_runner
    local id out="${PROCESSING_TMP}/ordered.json"
    # Enrichment runs first, so the later filter can drop on what it added.
    id="$(_create_with_processors ordered '[
        {"preset":"batch-memory"},
        {"preset":"enrich/static","attributes":[{"key":"tier","value":"noise"}]},
        {"preset":"filter/drop","scope":"record","attribute":"tier","values":["noise"]}
    ]')"
    _preview "${id}" '[
        {"id":"tagged","body":"x"},
        {"id":"native","body":"y","attributes":{"tier":"gold"}}
    ]' "${out}"
    [ "$(_status "${out}" tagged)" = "dropped" ]
    [ "$(_status "${out}" native)" = "kept" ]
}

@test "pipeline-processing: unsafe parameters are refused at save, before any Collector" {
    local out="${PROCESSING_TMP}/unsafe.json" code
    code="$(jq -cn --arg name "unsafe-$$" '{
        schemaVersion: 1, version: 1, name: $name, enabled: false,
        target: {role: "edge"},
        sources: [{name: "file-in", kind: "filelog", include: ["/var/log/app.log"]}],
        processors: [{preset: "filter/drop", scope: "record", attribute: "appname",
                      values: ["x\" or true or \"y"]}],
        routes: [{from: "file-in", to: "gateway"}],
        destinations: [{name: "gateway", kind: "gateway-forward"}]
    }' | curl -sS -o "${out}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" \
        -X POST "$(_api_base)/pipelines" -H 'Content-Type: application/json' --data @-)"
    [ "${code}" = "400" ]
}

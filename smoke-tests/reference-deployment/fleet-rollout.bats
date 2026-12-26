#!/usr/bin/env bats

# Live FLEET-07/08 proof. Rollout health is derived from durable OpAMP offer
# evidence and collector reports; the smoke never persists a synthetic rollout
# status. The negative project deliberately uses standalone MongoDB.

load 'test_helpers/utilities.bash'

_api_base() {
    printf 'http://%s:%s' "${REF_API_HOST}" "${REF_API_PORT}"
}

_api_request() {
    local method=$1
    local path=$2
    local body=$3
    local output=$4
    local args=(-sS -o "${output}" -w '%{http_code}' -b "${REF_COOKIE_JAR}" -X "${method}")
    if [ -n "${body}" ]; then
        args+=(-H 'Content-Type: application/json' --data "${body}")
    fi
    curl "${args[@]}" "$(_api_base)${path}"
}

_agent_json() {
    local role=$1
    docker compose exec -T db mongo --quiet hyperdx --eval "
        const agent = db.agents.findOne({role: '${role}'}, {
            _id: 0,
            instanceUid: 1,
            role: 1,
            labels: 1,
            configVersion: 1,
            offeredHash: 1,
            offeredAt: 1,
            lastSeen: 1,
            remoteConfigStatus: 1
        });
        print(JSON.stringify(agent));
    "
}

_wait_agent() {
    local role=$1
    local expression=$2
    local attempts=${3:-240}
    local state
    for _attempt in $(seq 1 "${attempts}"); do
        state="$(_agent_json "${role}")"
        if printf '%s' "${state}" | jq -e "${expression}" >/dev/null; then
            printf '%s' "${state}"
            return 0
        fi
        sleep 0.25
    done
    echo "❌ ${role} did not satisfy ${expression}; last state=${state}" >&3
    return 1
}

_negative_compose() {
    printf '%s\n' \
        'services:' \
        '  db:' \
        '    image: mongo:5.0.32-focal' \
        '    command: ["mongod", "--bind_ip_all", "--port", "27017"]' \
        '    healthcheck:' \
        '      test: ["CMD-SHELL", "mongo --quiet --eval '\''quit(db.runCommand({ping: 1}).ok ? 0 : 1)'\'' >/dev/null 2>&1"]' \
        '      interval: 2s' \
        '      timeout: 2s' \
        '      retries: 30' \
        '    volumes: ["db-data:/data/db"]' \
        '  app:' \
        '    image: clicksec-reference/app:local' \
        '    depends_on:' \
        '      db: {condition: service_healthy}' \
        '    environment:' \
        '      MONGO_URI: mongodb://db:27017/hyperdx' \
        '      FLEET_TRANSACTIONS_REQUIRED: "true"' \
        "      EXPRESS_SESSION_SECRET: '${EXPRESS_SESSION_SECRET}'" \
        '      HYPERDX_API_PORT: "8000"' \
        '      HYPERDX_APP_PORT: "8080"' \
        '      FRONTEND_URL: http://127.0.0.1:8080' \
        '      HYPERDX_APP_URL: http://localhost' \
        '      SERVER_URL: http://127.0.0.1:8000' \
        '      OPAMP_PORT: "4320"' \
        '      HYPERDX_LOG_LEVEL: info' \
        '      DEFAULT_CONNECTIONS: "[]"' \
        '      DEFAULT_SOURCES: "[]"' \
        '    ports: ["127.0.0.1::8000"]' \
        'volumes:' \
        '  db-data: {}'
}

_negative_docker() {
    _negative_compose | docker compose -p clicksec-reference-no-transactions -f - "$@"
}

_assert_project_absent() {
    local project=$1
    [ "$(docker ps -aq --filter "label=com.docker.compose.project=${project}" | wc -l)" -eq 0 ]
    [ "$(docker network ls -q --filter "label=com.docker.compose.project=${project}" | wc -l)" -eq 0 ]
    [ "$(docker volume ls -q --filter "label=com.docker.compose.project=${project}" | wc -l)" -eq 0 ]
}

setup() {
    # A failed assertion must not leave either supervisor frozen for the next
    # test or the suite teardown.
    docker compose unpause otel-collector otel-collector-edge >/dev/null 2>&1 || true
}

teardown() {
    docker compose unpause otel-collector otel-collector-edge >/dev/null 2>&1 || true
    _negative_docker down --volumes --remove-orphans >/dev/null 2>&1 || true
}

@test "fleet-rollout: reference Mongo proves transactions and mutation history is exactly coupled" {
    local transaction_probe mutation_code history_code history_count
    transaction_probe="$(
        docker compose exec -T db mongo --quiet hyperdx --eval '
            const hello = db.isMaster();
            if (!hello.ismaster || hello.setName !== "clicksec-reference-rs") quit(2);
            const session = db.getMongo().startSession();
            const probeDb = session.getDatabase("hyperdx");
            const probe = probeDb.reference_rollout_transaction_probe;
            probe.deleteMany({});
            session.startTransaction();
            probe.insertOne({_id: "must-abort"});
            session.abortTransaction();
            const leaked = probe.countDocuments({_id: "must-abort"});
            probe.drop();
            session.endSession();
            print(JSON.stringify({setName: hello.setName, writablePrimary: hello.ismaster, leaked: leaked}));
        '
    )"
    [ "$(printf '%s' "${transaction_probe}" | jq -r '.setName')" = "clicksec-reference-rs" ]
    [ "$(printf '%s' "${transaction_probe}" | jq -r '.writablePrimary')" = "true" ]
    [ "$(printf '%s' "${transaction_probe}" | jq -r '.leaked')" -eq 0 ]

    curl -fsS -b "${REF_COOKIE_JAR}" "$(_api_base)/fleet-config" >"${REF_SUITE_TMP}/fleet-before.json"
    [ "$(jq -r '.version' "${REF_SUITE_TMP}/fleet-before.json")" -eq 1 ]

    mutation_code="$(_api_request PUT /fleet-config \
        '{"expectedVersion":1,"content":{"service":{"telemetry":{"logs":{"level":"debug"}}}},"reason":"Reference staged rollout candidate"}' \
        "${REF_SUITE_TMP}/fleet-mutation.json")"
    [ "${mutation_code}" = "200" ]
    [ "$(jq -r '.version' "${REF_SUITE_TMP}/fleet-mutation.json")" -eq 2 ]
    [ "$(jq -r '.lastKnownGoodVersion' "${REF_SUITE_TMP}/fleet-mutation.json")" -eq 1 ]

    history_code="$(_api_request GET '/fleet-config/history?limit=10' '' "${REF_SUITE_TMP}/fleet-history.json")"
    [ "${history_code}" = "200" ]
    history_count="$(jq '.data | length' "${REF_SUITE_TMP}/fleet-history.json")"
    [ "${history_count}" -eq 1 ]
    jq -e '.data[0] | .version == 2 and .before == {} and
        .after == {"service":{"telemetry":{"logs":{"level":"debug"}}}} and
        .reason == "Reference staged rollout candidate" and
        (.actor.userId | type == "string") and (.actor.email | type == "string")' \
        "${REF_SUITE_TMP}/fleet-history.json" >/dev/null

    local database_truth
    database_truth="$(
        docker compose exec -T db mongo --quiet hyperdx --eval '
            print(JSON.stringify({
                configs: db.fleetconfigs.countDocuments({version: 2}),
                histories: db.versionhistories.countDocuments({entityKind: "fleet-config", version: 2})
            }));
        '
    )"
    [ "$(printf '%s' "${database_truth}" | jq -r '.configs')" -eq 1 ]
    [ "$(printf '%s' "${database_truth}" | jq -r '.histories')" -eq 1 ]

    _agent_json edge >"${REF_SUITE_TMP}/edge-baseline.json"
    _agent_json gateway >"${REF_SUITE_TMP}/gateway-baseline.json"
    [ "$(jq -r '.role' "${REF_SUITE_TMP}/edge-baseline.json")" = "edge" ]
    [ "$(jq -r '.role' "${REF_SUITE_TMP}/gateway-baseline.json")" = "gateway" ]
    [ "$(jq -r '.configVersion' "${REF_SUITE_TMP}/edge-baseline.json")" -eq 1 ]
    [ "$(jq -r '.configVersion' "${REF_SUITE_TMP}/gateway-baseline.json")" -eq 1 ]
    [ -n "$(jq -r '.offeredHash' "${REF_SUITE_TMP}/edge-baseline.json")" ]
}

@test "fleet-rollout: one segment rolls forward, stays honest when stale, and rolls back through the same path" {
    local preview_code start_code status_code offered applied stale rollback_code restored healthy_code
    local edge_hash edge_offered_at gateway_hash rollout_at
    edge_hash="$(jq -r '.offeredHash' "${REF_SUITE_TMP}/edge-baseline.json")"
    edge_offered_at="$(jq -r '.offeredAt' "${REF_SUITE_TMP}/edge-baseline.json")"
    gateway_hash="$(jq -r '.offeredHash' "${REF_SUITE_TMP}/gateway-baseline.json")"

    docker compose pause otel-collector-edge
    preview_code="$(_api_request POST /fleet-config/rollouts/preview \
        '{"selector":{"role":"edge"},"toVersion":2}' \
        "${REF_SUITE_TMP}/rollout-preview.json")"
    [ "${preview_code}" = "200" ]
    jq -e '.selector == {"role":"edge"} and .toVersion == 2 and .targetCount == 1' \
        "${REF_SUITE_TMP}/rollout-preview.json" >/dev/null

    start_code="$(_api_request POST /fleet-config/rollouts \
        '{"selector":{"role":"edge"},"toVersion":2,"expectedVersion":2,"reason":"Canary edge candidate"}' \
        "${REF_SUITE_TMP}/rollout-start.json")"
    [ "${start_code}" = "201" ]
    jq -e '.activeRollout | .selector == {"role":"edge"} and .fromVersion == 1 and .toVersion == 2' \
        "${REF_SUITE_TMP}/rollout-start.json" >/dev/null
    rollout_at="$(jq -r '.activeRollout.at' "${REF_SUITE_TMP}/rollout-start.json")"

    status_code="$(_api_request GET /fleet-config/rollouts/status '' "${REF_SUITE_TMP}/rollout-pending.json")"
    [ "${status_code}" = "200" ]
    jq -e '.aggregate == "partial" and .counts.pending == 1 and
        .counts.applied == 0 and .totalTargets == 1 and .completed == false' \
        "${REF_SUITE_TMP}/rollout-pending.json" >/dev/null
    [ "$(jq -r '.configVersion' <<<"$(_agent_json gateway)")" -eq 1 ]
    [ "$(jq -r '.offeredHash' <<<"$(_agent_json gateway)")" = "${gateway_hash}" ]

    docker compose unpause otel-collector-edge
    offered="$(_wait_agent edge \
        ".configVersion == 2 and .offeredHash != null and .offeredHash != \"${edge_hash}\"")"
    [ "$(printf '%s' "${offered}" | jq -r '.offeredHash')" != "${edge_hash}" ]
    [ "$(printf '%s' "${offered}" | jq -r '.offeredAt')" != "${edge_offered_at}" ]
    [[ "$(printf '%s' "${offered}" | jq -r '.offeredAt')" > "${rollout_at}" ]]
    applied="$(_wait_agent edge \
        '.configVersion == 2 and .remoteConfigStatus.status == "APPLIED" and
         .remoteConfigStatus.lastRemoteConfigHash == .offeredHash')"
    [ "$(printf '%s' "${applied}" | jq -r '.offeredHash')" != "${edge_hash}" ]
    [ "$(jq -r '.configVersion' <<<"$(_agent_json gateway)")" -eq 1 ]
    [ "$(jq -r '.offeredHash' <<<"$(_agent_json gateway)")" = "${gateway_hash}" ]

    docker compose pause otel-collector-edge
    docker compose exec -T db mongo --quiet hyperdx --eval '
        const result = db.agents.updateOne(
            {role: "edge"},
            {$set: {lastSeen: new Date(Date.now() - 3600000)}}
        );
        quit(result.matchedCount === 1 ? 0 : 1);
    ' >/dev/null
    status_code="$(_api_request GET /fleet-config/rollouts/status '' "${REF_SUITE_TMP}/rollout-stale.json")"
    [ "${status_code}" = "200" ]
    jq -e '.aggregate == "degraded" and .counts.stale == 1 and .completed == false' \
        "${REF_SUITE_TMP}/rollout-stale.json" >/dev/null
    stale="$(docker compose exec -T db mongo --quiet hyperdx --eval '
        const config = db.fleetconfigs.findOne({});
        print(JSON.stringify({lkg: config.lastKnownGoodVersion, active: config.activeRollout != null}));
    ')"
    [ "$(printf '%s' "${stale}" | jq -r '.lkg')" -eq 1 ]
    [ "$(printf '%s' "${stale}" | jq -r '.active')" = "true" ]

    rollback_code="$(_api_request POST /fleet-config/rollbacks \
        '{"selector":{"role":"edge"},"expectedVersion":2,"reason":"Restore last-known-good after stale canary"}' \
        "${REF_SUITE_TMP}/rollout-rollback.json")"
    [ "${rollback_code}" = "201" ]
    jq -e '.activeRollout | .selector == {"role":"edge"} and .fromVersion == 1 and .toVersion == 1' \
        "${REF_SUITE_TMP}/rollout-rollback.json" >/dev/null
    docker compose unpause otel-collector-edge

    restored="$(_wait_agent edge \
        '.configVersion == 1 and .remoteConfigStatus.status == "APPLIED" and
         .remoteConfigStatus.lastRemoteConfigHash == .offeredHash')"
    [ "$(printf '%s' "${restored}" | jq -r '.offeredHash')" = "${edge_hash}" ]
    [ "$(jq -r '.configVersion' <<<"$(_agent_json gateway)")" -eq 1 ]
    [ "$(jq -r '.offeredHash' <<<"$(_agent_json gateway)")" = "${gateway_hash}" ]

    healthy_code="$(_api_request GET /fleet-config/rollouts/status '' "${REF_SUITE_TMP}/rollback-healthy.json")"
    [ "${healthy_code}" = "200" ]
    jq -e '.aggregate == "healthy" and .counts.applied == 1 and .completed == true' \
        "${REF_SUITE_TMP}/rollback-healthy.json" >/dev/null

    docker compose restart app
    ref_wait_api "$(_api_base)/health" 300
    curl -fsS -b "${REF_COOKIE_JAR}" "$(_api_base)/fleet-config" >"${REF_SUITE_TMP}/fleet-after-restart.json"
    jq -e '.version == 2 and .lastKnownGoodVersion == 1 and has("activeRollout") == false' \
        "${REF_SUITE_TMP}/fleet-after-restart.json" >/dev/null
    restored="$(_wait_agent edge \
        '.configVersion == 1 and .remoteConfigStatus.status == "APPLIED" and
         .remoteConfigStatus.lastRemoteConfigHash == .offeredHash')"
    [ "$(printf '%s' "${restored}" | jq -r '.offeredHash')" = "${edge_hash}" ]
    [ "$(docker compose exec -T db mongo --quiet hyperdx --eval 'db.versionhistories.countDocuments({entityKind: "fleet-config"})')" -eq 1 ]
}

@test "fleet-rollout: standalone Mongo blocks the mutation surface without partial fleet state" {
    local port api_base register_code mutation_code history_code database_truth
    _negative_docker up -d
    port="$(_negative_docker port app 8000 | awk -F: '{print $NF}')"
    [ -n "${port}" ]
    api_base="http://127.0.0.1:${port}"
    ref_wait_api "${api_base}/health" 180

    register_code="$(
        curl -sS -o "${REF_SUITE_TMP}/negative-register.json" -w '%{http_code}' \
            -c "${REF_SUITE_TMP}/negative-cookies" -b "${REF_SUITE_TMP}/negative-cookies" \
            -X POST "${api_base}/register/password" \
            -H 'Content-Type: application/json' \
            --data '{"email":"negative@reference.clicksec.test","password":"ClickSec-Negative-2026!","confirmPassword":"ClickSec-Negative-2026!"}'
    )"
    [ "${register_code}" = "200" ]

    mutation_code="$(
        curl -sS -o "${REF_SUITE_TMP}/negative-mutation.json" -w '%{http_code}' \
            -b "${REF_SUITE_TMP}/negative-cookies" -X PUT "${api_base}/fleet-config" \
            -H 'Content-Type: application/json' \
            --data '{"expectedVersion":1,"content":{"release":"must-not-write"},"reason":"Negative transaction probe"}'
    )"
    [ "${mutation_code}" = "503" ]
    [ "$(jq -r '.message' "${REF_SUITE_TMP}/negative-mutation.json")" = "FleetTransactionsUnavailable" ]
    history_code="$(
        curl -sS -o "${REF_SUITE_TMP}/negative-history.json" -w '%{http_code}' \
            -b "${REF_SUITE_TMP}/negative-cookies" "${api_base}/fleet-config/history"
    )"
    [ "${history_code}" = "503" ]

    database_truth="$(_negative_docker exec -T db mongo --quiet hyperdx --eval '
        print(JSON.stringify({
            configs: db.fleetconfigs.countDocuments({}),
            histories: db.versionhistories.countDocuments({}),
            probes: db.fleet_transaction_probes.countDocuments({})
        }));
    ')"
    [ "$(printf '%s' "${database_truth}" | jq -r '.configs')" -eq 0 ]
    [ "$(printf '%s' "${database_truth}" | jq -r '.histories')" -eq 0 ]
    [ "$(printf '%s' "${database_truth}" | jq -r '.probes')" -eq 0 ]

    _negative_docker down --volumes --remove-orphans
    _assert_project_absent clicksec-reference-no-transactions
}

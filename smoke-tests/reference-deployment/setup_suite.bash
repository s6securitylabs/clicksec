#!/usr/bin/env bats

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

setup_suite() {
    # Phase 8 admission owns isolated scratch resources and must run before the
    # product reference stack is started. The dedicated admission file sets
    # this explicit guard so Bats' directory-wide suite hook stays inert.
    if [ "${CLICKSEC_PHASE8_ADMISSION:-}" = "1" ] || [ -n "${CLICKSEC_LAKE_RUN_ID:-}" ]; then
        return 0
    fi

    local repo_root
    repo_root="$(git rev-parse --show-toplevel)"

    # Target the reference project from any cwd. Absolute paths so helpers
    # that call `docker compose` without -f still hit these files.
    export COMPOSE_FILE="${repo_root}/docker-compose.yml:${repo_root}/docker-compose.reference.yml"
    export COMPOSE_PROJECT_NAME=clicksec-reference

    # Passwords and keys for this run only. clickhouse-client reads CLICKHOUSE_PASSWORD.
    local name
    for name in EXPRESS_SESSION_SECRET CLICKSEC_CLICKHOUSE_PASSWORD RUSTFS_ACCESS_KEY \
        RUSTFS_SECRET_KEY LAKEKEEPER_PG_PASSWORD LAKEKEEPER_PG_ENCRYPTION_KEY; do
        export "${name}=$(head -c 20 /dev/urandom | od -An -v -tx1 | tr -d ' \n')"
    done
    export CLICKHOUSE_PASSWORD="${CLICKSEC_CLICKHOUSE_PASSWORD}"

    validate_env
    if ! command -v jq >/dev/null 2>&1; then
        echo "❌ Error: jq is not installed. Please install jq to continue." >&3
        return 1
    fi

    if ! docker compose config -q; then
        echo "❌ Error: docker compose config failed (unresolved .env or invalid override)" >&3
        return 1
    fi

    local compose_json
    compose_json="$(docker compose config --format json)"
    REF_API_PORT="$(printf '%s' "${compose_json}" | jq -r '.services.app.environment.HYPERDX_API_PORT')"
    # Session cookies are scoped to FRONTEND_URL's hostname (api-app.ts).
    # Hitting 127.0.0.1 when the cookie domain is localhost drops the session.
    REF_API_HOST="$(
        printf '%s' "${compose_json}" \
            | jq -r '.services.app.environment.FRONTEND_URL' \
            | awk -F[/:] '{print $4}'
    )"
    if [ -z "${REF_API_PORT}" ] || [ "${REF_API_PORT}" = "null" ]; then
        echo "❌ Error: could not resolve HYPERDX_API_PORT from compose config" >&3
        return 1
    fi
    if [ -z "${REF_API_HOST}" ] || [ "${REF_API_HOST}" = "null" ]; then
        REF_API_HOST=localhost
    fi
    export REF_API_PORT
    export REF_API_HOST
    local api_base="http://${REF_API_HOST}:${REF_API_PORT}"

    REF_SUITE_TMP="$(mktemp -d "${TMPDIR:-/tmp}/clicksec-reference.XXXXXX")"
    export REF_SUITE_TMP
    export REF_COOKIE_JAR="${REF_SUITE_TMP}/cookies"

    # Gateway/edge OpAMP instance identity must be present at FIRST boot.
    # The gateway persists an incarnation derived from its instance id; if it
    # boots without one it falls back to the compose service name, writes
    # `otel-collector-<random>`, and then permanently refuses to start once the
    # real id arrives in stage 2 ("invalid persisted gateway incarnation").
    # Exporting the fixed ids here means the identity never changes under it.
    export GATEWAY_OPAMP_AGENT_INSTANCE_ID=00000000-0000-0000-0000-000000000001
    export EDGE_OPAMP_AGENT_INSTANCE_ID=00000000-0000-0000-0000-000000000002

    docker compose up -d --build
    ref_wait_api "${api_base}/health" 300

    # Mongo session store must accept connections before register.
    local db_wait=0
    until [ "${db_wait}" -ge 60 ]; do
        if docker compose exec -T db mongo --quiet --eval 'db.runCommand({ ping: 1 }).ok' >/dev/null 2>&1; then
            break
        fi
        db_wait=$((db_wait + 1))
        sleep 1
    done
    if [ "${db_wait}" -ge 60 ]; then
        echo "❌ Error: MongoDB did not accept connections within 60s" >&3
        return 1
    fi

    # Fresh-database bootstrap through the product path (A-06). Registration
    # creates the first team with collectorAuthenticationEnforced: true, so
    # the gateway OTLP receiver requires the raw team apiKey after apply.
    local register_code
    register_code="$(
        curl -sS -o "${REF_SUITE_TMP}/register.body" -w '%{http_code}' \
            -c "${REF_COOKIE_JAR}" -b "${REF_COOKIE_JAR}" \
            -X POST "${api_base}/register/password" \
            -H 'Content-Type: application/json' \
            --data '{"email":"smoke@reference.clicksec.test","password":"ClickSec-Smoke-2026!","confirmPassword":"ClickSec-Smoke-2026!"}'
    )"
    if [ "${register_code}" = "409" ]; then
        # Stale named volume still holds a team — obtain the session via login.
        local login_code
        login_code="$(
            curl -sS -o "${REF_SUITE_TMP}/login.body" -w '%{http_code}' \
                -c "${REF_COOKIE_JAR}" -b "${REF_COOKIE_JAR}" \
                -X POST "${api_base}/login/password" \
                -H 'Content-Type: application/json' \
                --data '{"email":"smoke@reference.clicksec.test","password":"ClickSec-Smoke-2026!"}'
        )"
        if [ "${login_code}" != "200" ]; then
            echo "❌ Error: POST /login/password returned ${login_code}" >&3
            cat "${REF_SUITE_TMP}/login.body" >&3 || true
            return 1
        fi
    elif [ "${register_code}" != "200" ]; then
        echo "❌ Error: POST /register/password returned ${register_code}" >&3
        cat "${REF_SUITE_TMP}/register.body" >&3 || true
        return 1
    fi

    local team_code
    team_code="$(
        curl -sS -o "${REF_SUITE_TMP}/team.body" -w '%{http_code}' \
            -c "${REF_COOKIE_JAR}" -b "${REF_COOKIE_JAR}" \
            "${api_base}/team"
    )"
    if [ "${team_code}" != "200" ]; then
        echo "❌ Error: GET /team returned ${team_code}" >&3
        cat "${REF_SUITE_TMP}/team.body" >&3 || true
        return 1
    fi
    local api_key
    api_key="$(jq -r '.apiKey' "${REF_SUITE_TMP}/team.body")"
    if [ -z "${api_key}" ] || [ "${api_key}" = "null" ]; then
        echo "❌ Error: GET /team returned an empty apiKey" >&3
        return 1
    fi

    # API-scoped bypass (2026-09-09). Suites that exercise only
    # authenticated HTTP surfaces — no fleet, no OpAMP, no collector telemetry —
    # may stop here with a booted stack and a registered session. Everything
    # below this point enrols both collectors and waits for the fleet to
    # converge, which is a large prerequisite those suites do not use.
    #
    # This bypass is OPT-IN and per-run: the default path is unchanged, so every
    # existing suite still gets the full fleet setup. A suite that asserts on
    # agents, rollout, drift, ingestion or lake behaviour must NOT use it, and
    # a run that sets it cannot claim any fleet or ingestion property.
    # See docs/clicksec/smoke-test-scopes.md.
    if [ "${CLICKSEC_SMOKE_SCOPE:-}" = "api" ]; then
        echo "🔎 CLICKSEC_SMOKE_SCOPE=api: stack booted and session registered; skipping collector enrolment and fleet convergence" >&3
        export CLICKSEC_SMOKE_SCOPE
        return 0
    fi

    # Stage 2 auth handoff: issue one-time, role-bound enrollment credentials
    # for stable supervisor identities. Raw values exist only in this process
    # environment and the mode-0700 suite directory. The team key remains the
    # ingestion credential; it cannot create a new Agent document.
    # Already exported before first boot (see above); repeated here only to keep
    # this block self-describing. Changing either value after first boot would
    # invalidate the persisted gateway incarnation.
    local gateway_enrollment="${REF_SUITE_TMP}/gateway-enrollment.body"
    local edge_enrollment="${REF_SUITE_TMP}/edge-enrollment.body"
    chmod 700 "${REF_SUITE_TMP}"
    curl -fsS -o "${gateway_enrollment}" \
        -c "${REF_COOKIE_JAR}" -b "${REF_COOKIE_JAR}" \
        -X POST "${api_base}/team/enrollment-tokens" \
        -H 'Content-Type: application/json' \
        --data '{"instanceUid":"00000000000000000000000000000001","role":"gateway","expiresInMinutes":60}'
    curl -fsS -o "${edge_enrollment}" \
        -c "${REF_COOKIE_JAR}" -b "${REF_COOKIE_JAR}" \
        -X POST "${api_base}/team/enrollment-tokens" \
        -H 'Content-Type: application/json' \
        --data '{"instanceUid":"00000000000000000000000000000002","role":"edge","expiresInMinutes":60}'
    chmod 600 "${gateway_enrollment}" "${edge_enrollment}"
    export GATEWAY_OPAMP_AGENT_AUTH
    GATEWAY_OPAMP_AGENT_AUTH="$(jq -r '.token' "${gateway_enrollment}")"
    export EDGE_OPAMP_AGENT_AUTH
    EDGE_OPAMP_AGENT_AUTH="$(jq -r '.token' "${edge_enrollment}")"
    if [ -z "${GATEWAY_OPAMP_AGENT_AUTH}" ] || [ "${GATEWAY_OPAMP_AGENT_AUTH}" = "null" ] || \
       [ -z "${EDGE_OPAMP_AGENT_AUTH}" ] || [ "${EDGE_OPAMP_AGENT_AUTH}" = "null" ]; then
        echo "❌ Error: enrollment-token issue returned empty material" >&3
        return 1
    fi

    # Both collectors must be recreated so their first authenticated contact
    # uses the bound token and fixed instance identity.
    export HYPERDX_API_KEY="${api_key}"
    export EDGE_INGESTION_API_KEY="${api_key}"
    docker compose up -d app otel-collector otel-collector-edge
    ref_wait_api "${api_base}/health" 300

    # The durable, agent-scoped state is the readiness condition. The transition
    # metric is secondary evidence and is asserted in opamp-status.bats after it
    # has had a chance to export; do not manufacture identities to increment it.
    local apply_wait=0
    local applied_agents=0
    until [ "${apply_wait}" -ge 180 ]; do
        applied_agents="$(
            docker compose exec -T db mongo --quiet hyperdx --eval \
                'db.agents.countDocuments({"remoteConfigStatus.status":"APPLIED"})' \
                2>/dev/null || true
        )"
        if [ "${applied_agents}" = "2" ]; then
            break
        fi
        apply_wait=$((apply_wait + 1))
        sleep 1
    done
    if [ "${applied_agents}" != "2" ]; then
        echo "❌ Error: expected exactly two persisted APPLIED agents" >&3
        return 1
    fi

    # Preserve the transition evidence before fleet-state restarts the app.
    # The helper tolerates schema creation races and retains the existing
    # 180-second budget; no agent is recreated to manufacture a transition.
    wait_for_rows 29000 \
        "SELECT count() FROM default.otel_metrics_sum WHERE MetricName = 'hyperdx.opamp.remote_config_applications' AND Attributes['status'] = 'APPLIED'" \
        1 \
        360

    # Do not hand control to stack-health while Docker still reports the
    # collectors as starting, even if their HTTP health endpoints already
    # answer. The smoke keeps its exact healthy assertion.
    local collector_health_wait=0
    local collector_health=""
    until [ "${collector_health_wait}" -ge 180 ]; do
        collector_health="$(
            docker compose ps --format json |
                jq -sr '
                    map(if type == "array" then .[] else . end) |
                    [
                        .[] |
                        select(
                            .Service == "otel-collector" or
                            .Service == "otel-collector-edge"
                        ) |
                        .Health
                    ] |
                    sort |
                    join(",")'
        )"
        if [ "${collector_health}" = "healthy,healthy" ]; then
            break
        fi
        collector_health_wait=$((collector_health_wait + 1))
        sleep 1
    done
    if [ "${collector_health}" != "healthy,healthy" ]; then
        echo "❌ Error: collectors did not both become healthy" >&3
        return 1
    fi
}

teardown_suite() {
    if [ "${CLICKSEC_PHASE8_ADMISSION:-}" = "1" ]; then
        return 0
    fi

    if [[ "${SKIP_CLEANUP}" == "1" ]] || [[ "$(echo "${SKIP_CLEANUP}" | tr '[:upper:]' '[:lower:]')" == "true" ]]; then
        echo "🔍  SKIP_CLEANUP is set, skipping container cleanup" >&3
        return 0
    fi
    # --profile firehose is required: down without the profile does not
    # always reap profile services. --remove-orphans alone left kafka /
    # lakekeeper / postgres running after firehose-toggle.bats (verified
    # 2026-08-14).
    # Every opt-in profile, so a preview runner cannot outlive the suite.
    docker compose --profile firehose --profile preview down --volumes --remove-orphans
    local project=${COMPOSE_PROJECT_NAME:-clicksec-reference}
    if [ "$(docker ps -aq --filter "label=com.docker.compose.project=${project}" | wc -l)" -ne 0 ] || \
       [ "$(docker network ls -q --filter "label=com.docker.compose.project=${project}" | wc -l)" -ne 0 ] || \
       [ "$(docker volume ls -q --filter "label=com.docker.compose.project=${project}" | wc -l)" -ne 0 ]; then
        echo "❌ Error: reference project resources remain after teardown" >&3
        return 1
    fi
    if [ -n "${REF_SUITE_TMP:-}" ] && [ -d "${REF_SUITE_TMP}" ]; then
        rm -rf "${REF_SUITE_TMP}"
    fi
}

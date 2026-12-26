#!/usr/bin/env bats

# Exercises DEPLOY-01: every default-profile service of the booted
# clicksec-reference stack is running, and healthy where a working
# healthcheck exists. A service that cannot prove health is reported as
# exactly that — never upgraded to healthy (truthful-status).
#
# Assertions use `docker compose ps --format json`, never the exit code
# of `docker compose up` (Pitfall 7).
#
# Port publications: the base compose still publishes gateway
# 4317/4318/13133/8888/24225 on 0.0.0.0. This file does not claim
# host-level edge-only ingress; 127.0.0.1:4319 is a convention, not a
# host firewall.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

# Normalize compose ps JSON: some versions emit NDJSON objects, others a
# single array. Flatten to an array of service objects.
_ps_json() {
    docker compose ps --format json | jq -s 'map(if type == "array" then .[] else . end)'
}

_expected_running_services() {
    docker compose config --services | grep -vx 'reference-mongo-init' | sort
}

# Services whose *resolved compose config* declares a healthcheck. An
# explicit `disable: true` (the preview runner has no health endpoint by
# design) declares none, so it is not held to Health=healthy. Image
# HEALTHCHECK alone is not enough to claim compose-config health.
_compose_healthcheck_services() {
    docker compose config --format json \
        | jq -r '.services | to_entries[] | select(.value.healthcheck != null and .value.healthcheck.disable != true) | .key' \
        | sort
}

# Live re-verify of collector :13133. 02-02 recorded Health=healthy after
# apply; do not treat that as settled. Probe both
# collectors and require a 200 + "Server available". Gateway :13133 is
# published on 0.0.0.0 by the base file (not a host isolation claim);
# edge :13133 is not published, so it is probed inside the container.
_probe_collector_13133() {
    local svc=$1
    local body=""
    local code=""
    if [ "${svc}" = "otel-collector" ]; then
        # Host probe of the published gateway port, plus in-container.
        code="$(curl -sS -o /tmp/ref-hc-gw.host -w '%{http_code}' --connect-timeout 3 http://127.0.0.1:13133/ || true)"
        body="$(cat /tmp/ref-hc-gw.host 2>/dev/null || true)"
        if [ "${code}" != "200" ] || ! printf '%s' "${body}" | grep -q 'Server available'; then
            echo "❌ gateway host :13133 probe failed (http=${code} body=${body})" >&3
            return 1
        fi
    fi
    body="$(
        docker compose exec -T "${svc}" \
            wget -q -O - -T 3 http://127.0.0.1:13133/ 2>/dev/null \
            || true
    )"
    if ! printf '%s' "${body}" | grep -q 'Server available'; then
        echo "❌ ${svc} in-container :13133 probe failed (body=${body})" >&3
        return 1
    fi
    return 0
}

_assert_stack_once() {
    local expected
    local ps
    local svc
    local state
    local health
    local hc_svcs
    expected="$(_expected_running_services)"
    ps="$(_ps_json)"
    hc_svcs="$(_compose_healthcheck_services)"

    if [ -z "${expected}" ]; then
        echo "❌ Error: docker compose config --services returned nothing" >&3
        return 1
    fi

    while IFS= read -r svc; do
        [ -z "${svc}" ] && continue
        state="$(printf '%s' "${ps}" | jq -r --arg s "${svc}" '
            [.[] | select(.Service == $s)] | first | .State // empty
        ')"
        health="$(printf '%s' "${ps}" | jq -r --arg s "${svc}" '
            [.[] | select(.Service == $s)] | first | .Health // empty
        ')"
        if [ "${state}" != "running" ]; then
            echo "❌ ${svc}: State=${state:-missing} (want running)" >&3
            return 1
        fi
        if printf '%s\n' "${hc_svcs}" | grep -qx "${svc}"; then
            if [ "${health}" != "healthy" ]; then
                echo "❌ ${svc}: compose healthcheck present but Health=${health:-none} (want healthy)" >&3
                return 1
            fi
        fi
    done <<< "${expected}"

    local init
    init="$(docker compose ps -a reference-mongo-init --format json | jq -s '
        map(if type == "array" then .[] else . end) | first
    ')"
    if [ "$(printf '%s' "${init}" | jq -r '.State // empty')" != "exited" ] || \
       [ "$(printf '%s' "${init}" | jq -r '.ExitCode // -1')" -ne 0 ]; then
        echo "❌ reference-mongo-init: expected completed one-shot with exit 0" >&3
        return 1
    fi

    # Collectors: 02-02 SUMMARY said :13133 survived apply. Re-verify live
    # this run (exact probes in _probe_collector_13133). Only if the probe
    # succeeds do we also require docker Health=healthy. A failed probe is
    # a failed test — we do not silently downgrade, and we never mark
    # healthy without the probe.
    for svc in otel-collector otel-collector-edge; do
        if ! _probe_collector_13133 "${svc}"; then
            return 1
        fi
        health="$(printf '%s' "${ps}" | jq -r --arg s "${svc}" '
            [.[] | select(.Service == $s)] | first | .Health // empty
        ')"
        if [ "${health}" != "healthy" ]; then
            echo "❌ ${svc}: :13133 answered but compose Health=${health:-none} (not upgraded)" >&3
            return 1
        fi
    done
    return 0
}

_running_set() {
    _ps_json | jq -r '[.[] | select(.State == "running") | .Service] | sort | .[]'
}

@test "stack-health: every default-profile service is running and healthy where a healthcheck exists" {
    _assert_stack_once
}

@test "stack-health: running service set is stable across two polls" {
    local first
    local second
    local expected
    expected="$(_expected_running_services)"
    first="$(_running_set)"
    sleep 3
    second="$(_running_set)"
    if [ "${first}" != "${second}" ]; then
        echo "❌ running set changed between polls" >&3
        echo "   first:" >&3
        echo "${first}" >&3
        echo "   second:" >&3
        echo "${second}" >&3
        return 1
    fi
    if [ "${first}" != "${expected}" ]; then
        echo "❌ running set does not match expected default-profile services" >&3
        echo "   running:" >&3
        echo "${first}" >&3
        echo "   expected:" >&3
        echo "${expected}" >&3
        return 1
    fi
}

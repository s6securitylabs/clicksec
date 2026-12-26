#!/usr/bin/env bats

# Deployment-level FLEET-01/02 proof. Mongo is queried directly for tenant
# binding; the authenticated route is checked independently for the public
# fleet projection. Health is intentionally not persisted, so an old identity
# can never be presented as currently healthy.

load 'test_helpers/utilities.bash'

_mongo_agents() {
    docker compose exec -T db mongo --quiet hyperdx --eval '
        db.agents.find({}, {
            _id: 0,
            instanceUid: 1,
            team: 1,
            role: 1,
            remoteConfigStatus: 1,
            lastSeen: 1,
            healthy: 1
        }).sort({instanceUid: 1}).forEach(function (agent) {
            print([
                agent.instanceUid,
                String(agent.team.valueOf()),
                agent.role,
                agent.remoteConfigStatus && agent.remoteConfigStatus.status,
                agent.lastSeen.toISOString(),
                Object.prototype.hasOwnProperty.call(agent, "healthy")
            ].join("\t"));
        });'
}

_api_agents() {
    curl -fsS \
        -b "${REF_COOKIE_JAR}" \
        "http://${REF_API_HOST}:${REF_API_PORT}/agents" |
        jq '.data'
}

_api_agent_rows() {
    _api_agents | jq -r '
        sort_by(.instanceUid)[] |
        [
            .instanceUid,
            .role,
            (.remoteConfigStatus.status // ""),
            .lastSeen,
            has("healthy")
        ] | @tsv'
}

_collector_healths() {
    docker compose ps --format json | jq -sr '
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
}

@test "fleet-state: Mongo and the authenticated API agree on the team-bound gateway and edge" {
    local team_id mongo_rows api_agents
    team_id="$(
        curl -fsS \
            -b "${REF_COOKIE_JAR}" \
            "http://${REF_API_HOST}:${REF_API_PORT}/team" |
            jq -r '._id'
    )"
    mongo_rows="$(_mongo_agents)"
    api_agents="$(_api_agents)"

    [ -n "${team_id}" ]
    [ "$(printf '%s\n' "${mongo_rows}" | sed '/^$/d' | wc -l)" -eq 2 ]
    [ "$(printf '%s\n' "${mongo_rows}" | cut -f2 | sort -u)" = "${team_id}" ]
    [ "$(printf '%s\n' "${mongo_rows}" | cut -f3 | sort | paste -sd, -)" = "edge,gateway" ]
    [ "$(printf '%s\n' "${mongo_rows}" | cut -f4 | sort -u)" = "APPLIED" ]

    [ "$(printf '%s' "${api_agents}" | jq 'length')" -eq 2 ]
    [ "$(printf '%s' "${api_agents}" | jq -r 'map(.role) | sort | join(",")')" = "edge,gateway" ]
    [ "$(printf '%s' "${api_agents}" | jq -r 'map(.remoteConfigStatus.status) | unique | join(",")')" = "APPLIED" ]

    local mongo_projection api_projection
    mongo_projection="$(printf '%s\n' "${mongo_rows}" | cut -f1,3-4)"
    api_projection="$(printf '%s' "${api_agents}" | jq -r 'sort_by(.instanceUid)[] | [.instanceUid, .role, .remoteConfigStatus.status] | @tsv')"
    [ "${api_projection}" = "${mongo_projection}" ]
}

@test "fleet-state: persisted identities survive an app process restart without a heartbeat" {
    local before_mongo after_mongo after_api restart_status=0
    before_mongo="$(_mongo_agents)"

    # Freeze both supervisors so the post-health reads cannot be explained by
    # re-enrollment. Always unpause before evaluating the captured assertions.
    docker compose pause otel-collector otel-collector-edge
    docker compose restart app || restart_status=$?
    ref_wait_api "http://${REF_API_HOST}:${REF_API_PORT}/health" 300 || restart_status=$?
    after_mongo="$(_mongo_agents)"
    after_api="$(_api_agent_rows)"
    docker compose unpause otel-collector otel-collector-edge || restart_status=$?

    # The reads above remain heartbeat-free. After unpausing, wait for Docker's
    # own 30-second health cycle to recover before returning control to later
    # tests; otherwise a correct pause can leak a transient unhealthy state.
    local health_wait=0 collector_health=""
    until [ "${health_wait}" -ge 120 ]; do
        collector_health="$(_collector_healths)"
        if [ "${collector_health}" = "healthy,healthy" ]; then
            break
        fi
        health_wait=$((health_wait + 1))
        sleep 1
    done
    if [ "${collector_health}" != "healthy,healthy" ]; then
        restart_status=1
    fi

    [ "${restart_status}" -eq 0 ]
    [ "${after_mongo}" = "${before_mongo}" ]

    local mongo_api_projection
    mongo_api_projection="$(printf '%s\n' "${after_mongo}" | cut -f1,3-6)"
    [ "${after_api}" = "${mongo_api_projection}" ]
}

@test "fleet-state: predecessor identities remain distinguishably stale and never healthy" {
    local state api_healthy_fields
    state="$(
        docker compose exec -T db mongo --quiet hyperdx --eval '
            var rows = db.agents.find({}, {
                _id: 0,
                role: 1,
                lastSeen: 1,
                healthy: 1
            }).toArray();
            var roles = ["edge", "gateway"];
            var duplicateRoles = 0;
            var staleRows = 0;
            var staleOrderValid = true;
            var roleCounts = {};
            roles.forEach(function (role) {
                var roleRows = rows.filter(function (row) {
                    return row.role === role;
                }).sort(function (a, b) {
                    return a.lastSeen.valueOf() - b.lastSeen.valueOf();
                });
                roleCounts[role] = roleRows.length;
                if (roleRows.length > 1) {
                    duplicateRoles += 1;
                    staleRows += roleRows.length - 1;
                    var current = roleRows[roleRows.length - 1].lastSeen;
                    roleRows.slice(0, -1).forEach(function (row) {
                        if (!(row.lastSeen < current)) staleOrderValid = false;
                    });
                }
            });
            print(JSON.stringify({
                count: rows.length,
                roleCounts: roleCounts,
                duplicateRoles: duplicateRoles,
                staleRows: staleRows,
                staleOrderValid: staleOrderValid,
                healthyFields: rows.filter(function (row) {
                    return Object.prototype.hasOwnProperty.call(row, "healthy");
                }).length
            }));'
    )"
    api_healthy_fields="$(_api_agents | jq '[.[] | select(has("healthy"))] | length')"

    [ "$(printf '%s' "${state}" | jq '.roleCounts.edge')" -ge 1 ]
    [ "$(printf '%s' "${state}" | jq '.roleCounts.gateway')" -ge 1 ]
    [ "$(printf '%s' "${state}" | jq '.healthyFields')" -eq 0 ]
    [ "${api_healthy_fields}" -eq 0 ]

    if [ "$(printf '%s' "${state}" | jq '.duplicateRoles')" -eq 0 ]; then
        # Supervisor storage survived for each persisted identity: no stale row.
        [ "$(printf '%s' "${state}" | jq '.count')" -eq 2 ]
        [ "$(printf '%s' "${state}" | jq '.staleRows')" -eq 0 ]
    else
        # Storage loss minted a new UID; every predecessor has an older lastSeen.
        [ "$(printf '%s' "${state}" | jq '.staleRows')" -ge 1 ]
        [ "$(printf '%s' "${state}" | jq -r '.staleOrderValid')" = "true" ]
    fi
}

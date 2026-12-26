#!/usr/bin/env bats

# Live FLEET-11 proof for the named reference Docker Compose deployment only.
# The images replace only the OpAMP supervisor in the already-built reference
# collector, so the repository's production collector pin is never changed.

load 'test_helpers/utilities.bash'

readonly UPGRADE_REPOSITORY="${CLICKSEC_REFERENCE_UPGRADE_REPOSITORY:-clicksec-reference/otel-collector-upgrade}"

_api_base() {
    printf 'http://%s:%s' "${REF_API_HOST}" "${REF_API_PORT}"
}

_api_request() {
    local method=$1
    local path=$2
    local body=$3
    local output=$4
    local args=(-fsS -o "${output}" -b "${REF_COOKIE_JAR}" -X "${method}")
    if [ -n "${body}" ]; then
        args+=(-H 'Content-Type: application/json' --data "${body}")
    fi
    curl "${args[@]}" "$(_api_base)${path}"
}

_agent_json() {
    local service=$1
    local instance_uid
    case "${service}" in
        otel-collector) instance_uid='00000000000000000000000000000001' ;;
        otel-collector-edge) instance_uid='00000000000000000000000000000002' ;;
        *) return 1 ;;
    esac
    docker compose exec -T db mongo --quiet hyperdx --eval "
        const agent = db.agents.findOne({instanceUid: '${instance_uid}'}, {
            _id: 0,
            instanceUid: 1,
            configVersion: 1,
            offeredHash: 1,
            offeredAt: 1,
            lastSeen: 1,
            remoteConfigStatus: 1,
            agentDescription: 1
        });
        print(JSON.stringify(agent));
    "
}

_reported_version() {
    jq -r '[.agentDescription.identifyingAttributes[]? |
        select(.key == "service.version") | .stringValue][0] // empty'
}

_wait_agent() {
    local service=$1
    local expression=$2
    local attempts=${3:-240}
    local state
    for _attempt in $(seq 1 "${attempts}"); do
        state="$(_agent_json "${service}")"
        if printf '%s' "${state}" | jq -e "${expression}" >/dev/null; then
            printf '%s' "${state}"
            return 0
        fi
        sleep 0.5
    done
    echo "❌ ${service} did not satisfy ${expression}; last state=${state}" >&3
    return 1
}

_wait_reported_version() {
    local service=$1
    local expected=$2
    local attempts=${3:-240}
    local state version
    for _attempt in $(seq 1 "${attempts}"); do
        state="$(_agent_json "${service}")"
        version="$(printf '%s' "${state}" | _reported_version)"
        if [ "${version}" = "${expected}" ]; then
            printf '%s' "${state}"
            return 0
        fi
        sleep 0.5
    done
    echo "❌ ${service} reported ${version}, expected ${expected}; last state=${state}" >&3
    return 1
}

_build_version_image() {
    local version=$1
    local tag=$2
    local base_image="${CLICKSEC_REFERENCE_UPGRADE_BASE_IMAGE:-clicksec-reference/otel-collector:local}"
    docker image inspect "${base_image}" >/dev/null || return 1
    printf '%s\n' \
        'ARG BASE_IMAGE=clicksec-reference/otel-collector:local' \
        'FROM ${BASE_IMAGE}' \
        'ARG REPORTED_VERSION' \
        'ENV CLICKSEC_IMAGE_SERVICE_VERSION=${REPORTED_VERSION}' |
        docker build --pull=false --provenance=false \
            --build-arg "BASE_IMAGE=${base_image}" \
            --build-arg "REPORTED_VERSION=${version}" \
            -t "${tag}" -f - . >/dev/null
}

_container_image() {
    local service=$1
    docker inspect "$(docker compose ps -q "${service}")" --format '{{.Image}}'
}

_container_reference() {
    local service=$1
    docker inspect "$(docker compose ps -q "${service}")" --format '{{.Config.Image}}'
}

_run_actuator() {
    node ../../scripts/clicksec/reference-image-rollout.mjs "$@"
}

setup() {
    export CLICKSEC_REFERENCE_API_URL="$(_api_base)"
    export CLICKSEC_REFERENCE_IMAGE_REPOSITORIES="${UPGRADE_REPOSITORY}"
    export CLICKSEC_REFERENCE_API_COOKIE
    CLICKSEC_REFERENCE_API_COOKIE="$(
        awk -F '\t' '
            (NF >= 7 && ($0 !~ /^#/ || $0 ~ /^#HttpOnly_/)) {
                printf "%s%s=%s", separator, $6, $7;
                separator = "; "
            }
        ' "${REF_COOKIE_JAR}"
    )"
    [ -n "${CLICKSEC_REFERENCE_API_COOKIE}" ]
}

teardown() {
    unset CLICKSEC_REFERENCE_GATEWAY_IMAGE CLICKSEC_REFERENCE_EDGE_IMAGE
    docker compose up -d --no-deps --force-recreate \
        otel-collector otel-collector-edge >/dev/null 2>&1 || true
    docker image rm -f \
        "${UPGRADE_REPOSITORY}:prior" \
        "${UPGRADE_REPOSITORY}:candidate" >/dev/null 2>&1 || true
    if [ -f "${REF_SUITE_TMP}/upgrade-image-ids" ]; then
        while read -r image_id; do
            docker image rm -f "${image_id}" >/dev/null 2>&1 || true
        done <"${REF_SUITE_TMP}/upgrade-image-ids"
    fi
}

@test "fleet-upgrade: immutable staged image upgrade and LKG rollback use one truthful path" {
    local prior_tag="${UPGRADE_REPOSITORY}:prior"
    local candidate_tag="${UPGRADE_REPOSITORY}:candidate"
    local prior_digest candidate_digest prior_ref candidate_ref
    local prior_image_id candidate_image_id
    local current_version baseline_version wrong_version candidate_version
    local edge_before gateway_before baseline_state upgraded_state restored_state
    local baseline_hash restored_hash rollout_at edge_container gateway_container

    _build_version_image 0.155.0 "${prior_tag}"
    _build_version_image 0.167.0 "${candidate_tag}"
    prior_ref="$(docker image inspect "${prior_tag}" --format '{{index .RepoDigests 0}}')"
    candidate_ref="$(docker image inspect "${candidate_tag}" --format '{{index .RepoDigests 0}}')"
    prior_digest="${prior_ref#*@}"
    candidate_digest="${candidate_ref#*@}"
    prior_image_id="$(docker image inspect "${prior_tag}" --format '{{.Id}}')"
    candidate_image_id="$(docker image inspect "${candidate_tag}" --format '{{.Id}}')"
    printf '%s\n%s\n' "${prior_image_id}" "${candidate_image_id}" \
        >"${REF_SUITE_TMP}/upgrade-image-ids"
    [ "${prior_digest}" != "${candidate_digest}" ]
    [ "${prior_ref}" = "${UPGRADE_REPOSITORY}@${prior_digest}" ]
    [ "${candidate_ref}" = "${UPGRADE_REPOSITORY}@${candidate_digest}" ]

    export CLICKSEC_REFERENCE_GATEWAY_IMAGE="${prior_ref}"
    export CLICKSEC_REFERENCE_EDGE_IMAGE="${prior_ref}"
    docker compose up -d --no-deps --force-recreate \
        otel-collector otel-collector-edge >/dev/null
    edge_before="$(_wait_reported_version otel-collector-edge 0.155.0)"
    gateway_before="$(_wait_reported_version otel-collector 0.155.0)"
    [ "$(jq -r '.instanceUid' <<<"${edge_before}")" = \
        '00000000000000000000000000000002' ]
    [ "$(jq -r '.instanceUid' <<<"${gateway_before}")" = \
        '00000000000000000000000000000001' ]

    _api_request GET /fleet-config '' "${REF_SUITE_TMP}/upgrade-fleet-before.json"
    current_version="$(jq -r '.version' "${REF_SUITE_TMP}/upgrade-fleet-before.json")"
    baseline_version=$((current_version + 1))
    wrong_version=$((baseline_version + 1))
    candidate_version=$((wrong_version + 1))
    _api_request PUT /fleet-config "$(jq -cn \
        --argjson expected "${current_version}" \
        --arg repository "${UPGRADE_REPOSITORY}" \
        --arg digest "${prior_digest}" \
        '{expectedVersion:$expected,content:{image:{repository:$repository,digest:$digest,expectedServiceVersion:"0.155.0"},service:{telemetry:{logs:{level:"info"}}}},reason:"Establish reference image rollback source"}')" \
        "${REF_SUITE_TMP}/upgrade-baseline-mutation.json"

    _run_actuator rollout --fleet-version "${baseline_version}" \
        --role edge --label compose-service=otel-collector-edge \
        >"${REF_SUITE_TMP}/upgrade-baseline-preview.json"
    jq -e '.dryRun == true and .plan.fleetVersion == '"${baseline_version}" \
        "${REF_SUITE_TMP}/upgrade-baseline-preview.json" >/dev/null
    _run_actuator rollout --fleet-version "${baseline_version}" \
        --role edge --label compose-service=otel-collector-edge --apply \
        >"${REF_SUITE_TMP}/upgrade-baseline-apply.json"
    jq -e '.converged == true and .completed == true and
        .status.aggregate == "healthy"' \
        "${REF_SUITE_TMP}/upgrade-baseline-apply.json" >/dev/null
    baseline_state="$(_wait_agent otel-collector-edge \
        ".configVersion == ${baseline_version} and
         .remoteConfigStatus.status == \"APPLIED\" and
         .remoteConfigStatus.lastRemoteConfigHash == .offeredHash")"
    baseline_hash="$(jq -r '.offeredHash' <<<"${baseline_state}")"
    _wait_agent otel-collector ".configVersion == ${current_version} and
        .offeredHash == \"$(jq -r '.offeredHash' <<<"${gateway_before}")\"" >/dev/null

    _api_request PUT /fleet-config "$(jq -cn \
        --argjson expected "${baseline_version}" \
        --arg repository "${UPGRADE_REPOSITORY}" \
        --arg digest "${candidate_digest}" \
        '{expectedVersion:$expected,content:{image:{repository:$repository,digest:$digest,expectedServiceVersion:"9.9.9"},service:{telemetry:{logs:{level:"debug"}}}},reason:"Stage wrong-version reference image proof"}')" \
        "${REF_SUITE_TMP}/upgrade-wrong-version-mutation.json"

    edge_container="$(docker compose ps -q otel-collector-edge)"
    docker compose pause otel-collector-edge >/dev/null
    docker compose exec -T db mongo --quiet hyperdx --eval '
        db.agents.updateOne(
            {"labels.compose-service": "otel-collector-edge"},
            {$set: {lastSeen: new Date(Date.now() - 3600000)}}
        );
    ' >/dev/null
    run _run_actuator rollout --fleet-version "${wrong_version}" \
        --role edge --label compose-service=otel-collector-edge --apply
    [ "${status}" -ne 0 ]
    [[ "${output}" == *stale* ]]
    [ "$(docker compose ps -q otel-collector-edge)" = "${edge_container}" ]
    docker compose unpause otel-collector-edge >/dev/null
    _wait_agent otel-collector-edge \
        '(.lastSeen | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) > (now - 30)' \
        >/dev/null
    _wait_reported_version otel-collector-edge 0.155.0 >/dev/null

    _run_actuator rollout --fleet-version "${wrong_version}" \
        --role edge --label compose-service=otel-collector-edge \
        >"${REF_SUITE_TMP}/upgrade-wrong-version-preview.json"
    jq -e --arg image "${candidate_ref}" \
        '.dryRun == true and .plan.image == $image and .plan.service == "otel-collector-edge"' \
        "${REF_SUITE_TMP}/upgrade-wrong-version-preview.json" >/dev/null
    run _run_actuator rollout --fleet-version "${wrong_version}" \
        --role edge --label compose-service=otel-collector-edge --apply
    [ "${status}" -ne 0 ]
    [[ "${output}" == *wrong-version* ]]
    _wait_reported_version otel-collector-edge 0.167.0 >/dev/null
    [ "$(_container_image otel-collector)" = "${prior_image_id}" ]

    _run_actuator rollback --fleet-version "${baseline_version}" \
        --role edge --label compose-service=otel-collector-edge --apply \
        >"${REF_SUITE_TMP}/upgrade-wrong-version-rollback.json"
    jq -e '.converged == true and .completed == true and
        .status.aggregate == "healthy"' \
        "${REF_SUITE_TMP}/upgrade-wrong-version-rollback.json" >/dev/null
    _wait_reported_version otel-collector-edge 0.155.0 >/dev/null

    _api_request PUT /fleet-config "$(jq -cn \
        --argjson expected "${wrong_version}" \
        --arg repository "${UPGRADE_REPOSITORY}" \
        --arg digest "${candidate_digest}" \
        '{expectedVersion:$expected,content:{image:{repository:$repository,digest:$digest,expectedServiceVersion:"0.167.0"},service:{telemetry:{logs:{level:"debug"}}}},reason:"Stage verified reference collector image candidate"}')" \
        "${REF_SUITE_TMP}/upgrade-candidate-mutation.json"

    _run_actuator rollout --fleet-version "${candidate_version}" \
        --role edge --label compose-service=otel-collector-edge \
        >"${REF_SUITE_TMP}/upgrade-candidate-preview.json"
    jq -e --arg image "${candidate_ref}" \
        '.dryRun == true and .plan.image == $image and .plan.service == "otel-collector-edge"' \
        "${REF_SUITE_TMP}/upgrade-candidate-preview.json" >/dev/null
    _run_actuator rollout --fleet-version "${candidate_version}" \
        --role edge --label compose-service=otel-collector-edge --apply \
        >"${REF_SUITE_TMP}/upgrade-candidate-apply.json"
    jq -e '.converged == true and .completed == false and
        .canaryActive == true and .status.aggregate == "healthy" and
        .status.completed == false and .status.agents[0].upgrade.upgraded == true' \
        "${REF_SUITE_TMP}/upgrade-candidate-apply.json" >/dev/null

    upgraded_state="$(_agent_json otel-collector-edge)"
    [ "$(jq -r '.instanceUid' <<<"${upgraded_state}")" = \
        "$(jq -r '.instanceUid' <<<"${edge_before}")" ]
    [ "$(printf '%s' "${upgraded_state}" | _reported_version)" = '0.167.0' ]
    [ "$(jq -r '.configVersion' <<<"${upgraded_state}")" -eq "${candidate_version}" ]
    [ "$(jq -r '.remoteConfigStatus.status' <<<"${upgraded_state}")" = 'APPLIED' ]
    [ "$(jq -r '.remoteConfigStatus.lastRemoteConfigHash' <<<"${upgraded_state}")" = \
        "$(jq -r '.offeredHash' <<<"${upgraded_state}")" ]
    rollout_at="$(jq -r '.status.activeRollout.at' \
        "${REF_SUITE_TMP}/upgrade-candidate-apply.json")"
    [[ "$(jq -r '.offeredAt' <<<"${upgraded_state}")" > "${rollout_at}" ]]
    [ "$(_container_image otel-collector-edge)" = "${candidate_image_id}" ]
    [ "$(_container_reference otel-collector-edge)" = "${candidate_ref}" ]
    [ "$(_container_image otel-collector)" = "${prior_image_id}" ]
    [ "$(_container_reference otel-collector)" = "${prior_ref}" ]
    gateway_container="$(docker compose ps -q otel-collector)"

    _run_actuator rollback --fleet-version "${baseline_version}" \
        --role edge --label compose-service=otel-collector-edge --apply \
        >"${REF_SUITE_TMP}/upgrade-rollback-apply.json"
    jq -e '.converged == true and .completed == true and
        .status.aggregate == "healthy" and
        .status.completed == true and .status.agents[0].upgrade.upgraded == true' \
        "${REF_SUITE_TMP}/upgrade-rollback-apply.json" >/dev/null
    restored_state="$(_agent_json otel-collector-edge)"
    [ "$(jq -r '.instanceUid' <<<"${restored_state}")" = \
        "$(jq -r '.instanceUid' <<<"${edge_before}")" ]
    [ "$(printf '%s' "${restored_state}" | _reported_version)" = '0.155.0' ]
    [ "$(jq -r '.configVersion' <<<"${restored_state}")" -eq "${baseline_version}" ]
    restored_hash="$(jq -r '.offeredHash' <<<"${restored_state}")"
    # Each rollout generation gets a fresh receipt hash, even for restored bytes.
    [ "${restored_hash}" != "${baseline_hash}" ]
    [ "$(jq -r '.remoteConfigStatus.lastRemoteConfigHash' <<<"${restored_state}")" = \
        "${restored_hash}" ]
    [ "$(_container_image otel-collector-edge)" = "${prior_image_id}" ]
    [ "$(_container_reference otel-collector-edge)" = "${prior_ref}" ]
    [ "$(docker compose ps -q otel-collector)" = "${gateway_container}" ]
    [ "$(_container_image otel-collector)" = "${prior_image_id}" ]
    [ "$(_container_reference otel-collector)" = "${prior_ref}" ]
}

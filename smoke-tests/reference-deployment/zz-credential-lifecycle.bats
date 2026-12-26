#!/usr/bin/env bats

# FLEET-10 durable transport truth. Canary credentials and certificates exist
# only below the mode-0700 suite directory and are removed by suite teardown.

load 'test_helpers/utilities.bash'

TLS_PROXY_CONTAINER=clicksec-reference-opamp-tls-canary

teardown() {
    docker rm -f "${TLS_PROXY_CONTAINER}" >/dev/null 2>&1 || true
}

_agent_last_seen() {
    local role=$1
    docker compose exec -T db mongo --quiet hyperdx --eval \
        "var row=db.agents.findOne({role:'${role}'},{lastSeen:1}); print(row ? row.lastSeen.toISOString() : '');"
}

_agent_status() {
    local role=$1
    docker compose exec -T db mongo --quiet hyperdx --eval \
        "var row=db.agents.findOne({role:'${role}'},{remoteConfigStatus:1}); print(row && row.remoteConfigStatus ? row.remoteConfigStatus.status : '');"
}

_wait_for_new_last_seen() {
    local role=$1
    local previous=$2
    local attempts=0
    local observed=""
    until [ "${attempts}" -ge 45 ]; do
        observed="$(_agent_last_seen "${role}")"
        if [ -n "${observed}" ] && [ "${observed}" != "${previous}" ]; then
            printf '%s' "${observed}"
            return 0
        fi
        attempts=$((attempts + 1))
        sleep 1
    done
    return 1
}

_restart_managed_collector() {
    local service=$1
    docker compose exec -T "${service}" sh -c \
        'child_pid="$(pidof otelcontribcol)"; test -n "${child_pid}"; kill "${child_pid}"'
}

_proxy_class_count() {
    local credential_class=$1
    local certificate_class=$2
    local acceptance_class=$3
    docker logs "${TLS_PROXY_CONTAINER}" 2>&1 |
        grep -Ec "^credential=${credential_class} certificate=${certificate_class} acceptance=${acceptance_class}$" || true
}

_wait_for_proxy_class() {
    local credential_class=$1
    local certificate_class=$2
    local acceptance_class=$3
    local previous_count=${4:-0}
    local attempts=0
    local observed=0
    until [ "${attempts}" -ge 45 ]; do
        observed="$(_proxy_class_count "${credential_class}" "${certificate_class}" "${acceptance_class}")"
        if [ "${observed}" -gt "${previous_count}" ]; then
            return 0
        fi
        attempts=$((attempts + 1))
        sleep 1
    done
    return 1
}

_generate_tls_canaries() {
    local tls_dir=$1
    mkdir -p "${tls_dir}"
    chmod 700 "${tls_dir}"
    umask 077

    openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
        -subj '/CN=ClickSec Task3 Server CA' \
        -keyout "${tls_dir}/server-ca-key.pem" \
        -out "${tls_dir}/server-ca.pem" >/dev/null 2>&1
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
        -subj '/CN=ClickSec Task3 Client CA' \
        -keyout "${tls_dir}/client-ca-key.pem" \
        -out "${tls_dir}/client-ca.pem" >/dev/null 2>&1
    openssl req -newkey rsa:2048 -nodes \
        -subj '/CN=opamp-tls-canary' \
        -addext 'subjectAltName=DNS:opamp-tls-canary' \
        -keyout "${tls_dir}/server-key.pem" \
        -out "${tls_dir}/server.csr" >/dev/null 2>&1
    openssl x509 -req -days 1 -copy_extensions copy \
        -in "${tls_dir}/server.csr" \
        -CA "${tls_dir}/server-ca.pem" \
        -CAkey "${tls_dir}/server-ca-key.pem" -CAcreateserial \
        -out "${tls_dir}/server.pem" >/dev/null 2>&1

    local version
    for version in v1 v2; do
        openssl req -newkey rsa:2048 -nodes \
            -subj "/CN=clicksec-task3-client-${version}" \
            -keyout "${tls_dir}/client-${version}-key.pem" \
            -out "${tls_dir}/client-${version}.csr" >/dev/null 2>&1
        openssl x509 -req -days 1 \
            -in "${tls_dir}/client-${version}.csr" \
            -CA "${tls_dir}/client-ca.pem" \
            -CAkey "${tls_dir}/client-ca-key.pem" -CAcreateserial \
            -out "${tls_dir}/client-${version}.pem" >/dev/null 2>&1
    done

    openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
        -subj '/CN=ClickSec Task3 Untrusted Server CA' \
        -keyout "${tls_dir}/untrusted-server-ca-key.pem" \
        -out "${tls_dir}/untrusted-server-ca.pem" >/dev/null 2>&1

    chmod 600 "${tls_dir}"/*-key.pem
    find "${tls_dir}" -maxdepth 1 -type f -name '*.pem' \
        ! -name '*-key.pem' -exec chmod 644 {} +
    chmod 600 "${tls_dir}"/*-key.pem
    # Keep private keys mode 0600 while granting ownership only to the
    # supervisor runtime identity that consumes the two external bind mounts.
    docker run --rm -v "${tls_dir}:/tls" alpine:3.20 \
        chown 10001:10001 \
        /tls/client-v1-key.pem /tls/client-v2-key.pem >/dev/null

    ! cmp -s "${tls_dir}/server-ca.pem" "${tls_dir}/client-ca.pem"
    openssl verify -CAfile "${tls_dir}/server-ca.pem" \
        "${tls_dir}/server.pem" >/dev/null
    openssl verify -CAfile "${tls_dir}/client-ca.pem" \
        "${tls_dir}/client-v1.pem" "${tls_dir}/client-v2.pem" >/dev/null
}

_write_proxy_config() {
    local tls_dir=$1
    local previous_key=$2
    local current_key=$3
    local config_file="${tls_dir}/nginx.conf"

    umask 077
    cat >"${config_file}" <<EOF
events {}
http {
  map \$http_authorization \$credential_class {
    default other;
    "${previous_key}" previous;
    "${current_key}" current;
  }
  map \$ssl_client_s_dn \$certificate_class {
    default other;
    ~clicksec-task3-client-v1 v1;
    ~clicksec-task3-client-v2 v2;
  }
  map \$upstream_status \$acceptance_class {
    default rejected;
    200 accepted;
  }
  log_format classes 'credential=\$credential_class certificate=\$certificate_class acceptance=\$acceptance_class';
  access_log /dev/stdout classes;
  server {
    listen 8443 ssl;
    server_name opamp-tls-canary;
    ssl_certificate /tls/server.pem;
    ssl_certificate_key /tls/server-key.pem;
    ssl_client_certificate /tls/client-ca.pem;
    ssl_verify_client on;
    location / {
      proxy_pass http://app:4320;
      proxy_http_version 1.1;
      proxy_set_header Host \$host;
      proxy_set_header Upgrade \$http_upgrade;
      proxy_set_header Connection \$connection_upgrade;
    }
  }
  map \$http_upgrade \$connection_upgrade {
    default upgrade;
    '' close;
  }
}
EOF
    chmod 600 "${config_file}"
}

_use_tls_files() {
    local server_trust_host_file=$1
    local client_cert_host_file=$2
    local client_key_host_file=$3
    export OPAMP_SERVER_URL=https://opamp-tls-canary:8443
    export OPAMP_TLS_INSECURE_SKIP_VERIFY=false
    export OPAMP_TLS_CA_HOST_FILE="${server_trust_host_file}"
    export OPAMP_TLS_CA_FILE=/run/clicksec/opamp/ca.pem
    export OPAMP_TLS_CLIENT_CERT_HOST_FILE="${client_cert_host_file}"
    export OPAMP_TLS_CLIENT_CERT_FILE=/run/clicksec/opamp/client.pem
    export OPAMP_TLS_CLIENT_KEY_HOST_FILE="${client_key_host_file}"
    export OPAMP_TLS_CLIENT_KEY_FILE=/run/clicksec/opamp/client-key.pem
    export OPAMP_TLS_SERVER_NAME=opamp-tls-canary
}

@test "credential-lifecycle: reference compose parameterizes TLS files and hardens assigned listeners" {
    local compose_json
    compose_json="$(docker compose config --format json)"

    [ "$(printf '%s' "${compose_json}" | jq -r '.services["otel-collector"].environment.OPAMP_TLS_INSECURE_SKIP_VERIFY')" = "false" ]
    [ "$(printf '%s' "${compose_json}" | jq -r '.services["otel-collector-edge"].environment.OPAMP_TLS_INSECURE_SKIP_VERIFY')" = "false" ]
    [ "$(printf '%s' "${compose_json}" | jq -r '[.services["otel-collector"].ports[] | select(.target == 8888 or .target == 24225) | .host_ip] | unique | join(",")')" = "127.0.0.1" ]
    [ "$(printf '%s' "${compose_json}" | jq -r '[.services["otel-collector"].volumes[] | select(.target | startswith("/run/clicksec/opamp/"))] | length')" -eq 3 ]
    [ "$(printf '%s' "${compose_json}" | jq -r '.services.app.environment | has("OPAMP_CONNECTION_SETTINGS_ENDPOINT")')" = "false" ]
}

@test "credential-lifecycle: trusted mTLS rotates through distinct operator state while product offers stay disabled" {
    REF_TLS_TMP="${REF_SUITE_TMP}/opamp-tls"
    export REF_TLS_TMP
    _generate_tls_canaries "${REF_TLS_TMP}"

    local rotate_body="${REF_TLS_TMP}/rotate.json"
    curl -fsS -o "${rotate_body}" \
        -b "${REF_COOKIE_JAR}" \
        -X PATCH "http://${REF_API_HOST}:${REF_API_PORT}/team/apiKey" \
        -H 'Content-Type: application/json' \
        --data '{"gracePeriodMinutes":5}'
    chmod 600 "${rotate_body}"
    local current_key
    current_key="$(jq -r '.newApiKey' "${rotate_body}")"
    [ -n "${current_key}" ]
    [ "${current_key}" != "null" ]

    _write_proxy_config "${REF_TLS_TMP}" "${HYPERDX_API_KEY}" "${current_key}"
    docker run --rm -d \
        --name "${TLS_PROXY_CONTAINER}" \
        --network clicksec-reference_internal \
        --network-alias opamp-tls-canary \
        -v "${REF_TLS_TMP}:/tls:ro" \
        -v "${REF_TLS_TMP}/nginx.conf:/etc/nginx/nginx.conf:ro" \
        nginx:1.27-alpine >/dev/null

    # The first canary uses only the old durable key and static client v1.
    _use_tls_files \
        "${REF_TLS_TMP}/server-ca.pem" \
        "${REF_TLS_TMP}/client-v1.pem" \
        "${REF_TLS_TMP}/client-v1-key.pem"
    export EDGE_OPAMP_AGENT_AUTH="${HYPERDX_API_KEY}"
    local before_previous previous_seen
    before_previous="$(_agent_last_seen edge)"
    docker compose up -d --force-recreate otel-collector-edge >/dev/null
    _wait_for_proxy_class previous v1 accepted 0
    previous_seen="$(_wait_for_new_last_seen edge "${before_previous}")"
    [ -n "${previous_seen}" ]
    [ "$(_agent_status edge)" = "APPLIED" ]
    [ "$(_proxy_class_count current v2 accepted)" -eq 0 ]

    # A process restart with unchanged operator state remains previous/v1. No
    # server-pushed credential or certificate is available to survive it.
    local previous_count
    previous_count="$(_proxy_class_count previous v1 accepted)"
    docker compose restart otel-collector-edge >/dev/null
    _wait_for_proxy_class previous v1 accepted "${previous_count}"

    # The only supported cutover is an operator update of both durable inputs.
    _use_tls_files \
        "${REF_TLS_TMP}/server-ca.pem" \
        "${REF_TLS_TMP}/client-v2.pem" \
        "${REF_TLS_TMP}/client-v2-key.pem"
    export EDGE_OPAMP_AGENT_AUTH="${current_key}"
    local before_current current_seen
    before_current="$(_agent_last_seen edge)"
    docker compose up -d --force-recreate otel-collector-edge >/dev/null
    _wait_for_proxy_class current v2 accepted 0
    current_seen="$(_wait_for_new_last_seen edge "${before_current}")"
    [ -n "${current_seen}" ]
    [ "$(_agent_status edge)" = "APPLIED" ]

    # After grace expiry, the managed child still exchanges successfully using
    # current/v2. The proxy class is adoption truth; lastSeen is supporting.
    docker compose exec -T db mongo --quiet hyperdx --eval \
        'db.teams.updateMany({},{$set:{previousApiKeyExpiresAt:new Date(0)}})' \
        >/dev/null
    local current_count after_expiry
    current_count="$(_proxy_class_count current v2 accepted)"
    _restart_managed_collector otel-collector-edge
    _wait_for_proxy_class current v2 accepted "${current_count}"
    after_expiry="$(_wait_for_new_last_seen edge "${current_seen}")"
    [ -n "${after_expiry}" ]

    # Stale durable previous/v1 state now fails before an agent write.
    _use_tls_files \
        "${REF_TLS_TMP}/server-ca.pem" \
        "${REF_TLS_TMP}/client-v1.pem" \
        "${REF_TLS_TMP}/client-v1-key.pem"
    export EDGE_OPAMP_AGENT_AUTH="${HYPERDX_API_KEY}"
    local old_accepted_count stale_baseline
    old_accepted_count="$(_proxy_class_count previous v1 accepted)"
    docker compose stop otel-collector-edge >/dev/null
    sleep 1
    stale_baseline="$(_agent_last_seen edge)"
    docker compose up -d --force-recreate otel-collector-edge >/dev/null
    _wait_for_proxy_class previous v1 rejected 0
    sleep 3
    [ "$(_proxy_class_count previous v1 accepted)" -eq "${old_accepted_count}" ]
    [ "$(_agent_last_seen edge)" = "${stale_baseline}" ]

    # An unrelated server trust root rejects the endpoint without changing
    # fleet state or weakening verification.
    _use_tls_files \
        "${REF_TLS_TMP}/untrusted-server-ca.pem" \
        "${REF_TLS_TMP}/client-v2.pem" \
        "${REF_TLS_TMP}/client-v2-key.pem"
    export EDGE_OPAMP_AGENT_AUTH="${current_key}"
    local untrusted_baseline
    docker compose stop otel-collector-edge >/dev/null
    sleep 1
    untrusted_baseline="$(_agent_last_seen edge)"
    docker compose up -d --force-recreate otel-collector-edge >/dev/null
    sleep 8
    [ "$(_agent_last_seen edge)" = "${untrusted_baseline}" ]
    docker compose logs --since 30s otel-collector-edge 2>&1 |
        grep -Eq 'unknown authority|certificate verification failed'

    # Recover both roles from the operator-controlled current/v2 state and
    # leave the shared reference stack APPLIED and healthy for teardown.
    _use_tls_files \
        "${REF_TLS_TMP}/server-ca.pem" \
        "${REF_TLS_TMP}/client-v2.pem" \
        "${REF_TLS_TMP}/client-v2-key.pem"
    export GATEWAY_OPAMP_AGENT_AUTH="${current_key}"
    export EDGE_OPAMP_AGENT_AUTH="${current_key}"
    export EDGE_INGESTION_API_KEY="${current_key}"
    local before_gateway before_edge final_current_count
    before_gateway="$(_agent_last_seen gateway)"
    before_edge="$(_agent_last_seen edge)"
    final_current_count="$(_proxy_class_count current v2 accepted)"
    docker compose up -d --force-recreate otel-collector otel-collector-edge \
        >/dev/null
    _wait_for_proxy_class current v2 accepted "${final_current_count}"
    local recovered_gateway recovered_edge
    recovered_gateway="$(_wait_for_new_last_seen gateway "${before_gateway}")"
    recovered_edge="$(_wait_for_new_last_seen edge "${before_edge}")"
    [ -n "${recovered_gateway}" ]
    [ -n "${recovered_edge}" ]
    [ "$(_agent_status gateway)" = "APPLIED" ]
    [ "$(_agent_status edge)" = "APPLIED" ]
}

#!/usr/bin/env bats

# Exercises DEPLOY-02 S3 behavior on the always-on RustFS service:
# authenticated bucket create + put/get via curl --aws-sigv4. Nothing
# else in Phase 2 writes to S3. stack-health.bats covers running+healthy.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

_rustfs_cfg() {
    docker compose config --format json
}

_wait_rustfs_healthy() {
    local i
    for i in $(seq 1 60); do
        local health
        health="$(
            docker compose ps --format json rustfs \
                | jq -s -r 'map(if type == "array" then .[] else . end) | first | .Health // empty'
        )"
        if [ "${health}" = "healthy" ]; then
            return 0
        fi
        sleep 1
    done
    echo "❌ rustfs did not become healthy" >&3
    return 1
}

@test "rustfs: authenticated put/get round-trips and anonymous get is refused" {
    _wait_rustfs_healthy

    local cfg
    local access
    local secret
    local published
    cfg="$(_rustfs_cfg)"
    access="$(printf '%s' "${cfg}" | jq -r '.services.rustfs.environment.RUSTFS_ACCESS_KEY')"
    secret="$(printf '%s' "${cfg}" | jq -r '.services.rustfs.environment.RUSTFS_SECRET_KEY')"
    published="$(
        printf '%s' "${cfg}" \
            | jq -r '.services.rustfs.ports[] | select(.target == 9000) | .published'
    )"
    if [ -z "${access}" ] || [ "${access}" = "null" ] || [ -z "${secret}" ] || [ "${secret}" = "null" ]; then
        echo "❌ could not resolve RustFS credentials from compose config" >&3
        return 1
    fi
    if [ -z "${published}" ] || [ "${published}" = "null" ]; then
        echo "❌ could not resolve RustFS published S3 port from compose config" >&3
        return 1
    fi

    local base="http://127.0.0.1:${published}"
    local bucket="${base}/clicksec-smoke"
    local object="${bucket}/probe.txt"
    local body='reference-deployment-rustfs-probe'

    local code
    code="$(
        curl -sS -o /tmp/ref-rustfs-bkt.out -w '%{http_code}' \
            --aws-sigv4 'aws:amz:us-east-1:s3' --user "${access}:${secret}" \
            -X PUT "${bucket}"
    )"
    if [ "${code}" != "200" ]; then
        echo "❌ PUT bucket returned ${code}" >&3
        cat /tmp/ref-rustfs-bkt.out >&3 || true
        return 1
    fi

    code="$(
        curl -sS -o /tmp/ref-rustfs-put.out -w '%{http_code}' \
            --aws-sigv4 'aws:amz:us-east-1:s3' --user "${access}:${secret}" \
            -X PUT "${object}" --data "${body}"
    )"
    if [ "${code}" != "200" ]; then
        echo "❌ PUT object returned ${code}" >&3
        cat /tmp/ref-rustfs-put.out >&3 || true
        return 1
    fi

    local got
    got="$(
        curl -sS --aws-sigv4 'aws:amz:us-east-1:s3' --user "${access}:${secret}" \
            "${object}"
    )"
    if [ "${got}" != "${body}" ]; then
        echo "❌ GET object body mismatch: '${got}'" >&3
        return 1
    fi

    local unauth_code
    local unauth_body
    unauth_code="$(
        curl -sS -o /tmp/ref-rustfs-unauth.out -w '%{http_code}' "${object}"
    )"
    unauth_body="$(cat /tmp/ref-rustfs-unauth.out 2>/dev/null || true)"
    echo "   unauthenticated GET observed HTTP ${unauth_code}" >&3
    if [ "${unauth_code}" -lt 400 ] 2>/dev/null; then
        echo "❌ unauthenticated GET returned ${unauth_code} (want 4xx)" >&3
        return 1
    fi
    if printf '%s' "${unauth_body}" | grep -q "${body}"; then
        echo "❌ unauthenticated GET returned the object body" >&3
        return 1
    fi
}

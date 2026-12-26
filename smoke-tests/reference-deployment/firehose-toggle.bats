#!/usr/bin/env bats

# Exercises DEPLOY-02 firehose toggle: services start healthy. No
# delivery to Kafka/Iceberg until Phase 8. Never treat `docker compose
# up` exit 0 as success (Pitfall 7). Teardown uses
# Teardown must pass --profile firehose: --remove-orphans alone left
# profile containers running (verified 2026-08-14). setup_suite.bash
# now uses `docker compose --profile firehose down --volumes --remove-orphans`.

load 'test_helpers/utilities.bash'
load 'test_helpers/assertions.bash'

_ps_json() {
    docker compose --profile firehose ps --format json \
        | jq -s 'map(if type == "array" then .[] else . end)'
}

# Long-running firehose services must be running+healthy. lakekeeper-migrate
# is a oneshot (command migrate, restart: no) and must exit 0, not stay up.
_firehose_long_running() {
    printf '%s\n' kafka postgres lakekeeper
}

@test "firehose-toggle: services start healthy; no delivery until Phase 8" {
    docker compose --profile firehose up -d

    local i
    local svc
    local ok=0
    for i in $(seq 1 90); do
        local ps
        local fail=0
        ps="$(_ps_json)"
        for svc in $(_firehose_long_running); do
            local state
            local health
            state="$(printf '%s' "${ps}" | jq -r --arg s "${svc}" '[.[] | select(.Service == $s)] | first | .State // empty')"
            health="$(printf '%s' "${ps}" | jq -r --arg s "${svc}" '[.[] | select(.Service == $s)] | first | .Health // empty')"
            if [ "${state}" != "running" ] || [ "${health}" != "healthy" ]; then
                fail=1
            fi
        done
        # oneshot migrate: completed successfully (exited 0) or already gone
        local mig_state
        local mig_exit
        mig_state="$(printf '%s' "${ps}" | jq -r '[.[] | select(.Service == "lakekeeper-migrate")] | first | .State // empty')"
        mig_exit="$(printf '%s' "${ps}" | jq -r '[.[] | select(.Service == "lakekeeper-migrate")] | first | .ExitCode // empty')"
        if [ -n "${mig_state}" ] && [ "${mig_state}" != "exited" ]; then
            fail=1
        fi
        if [ "${mig_state}" = "exited" ] && [ "${mig_exit}" != "0" ]; then
            fail=1
        fi
        if [ "${fail}" = "0" ]; then
            ok=1
            break
        fi
        sleep 2
    done

    if [ "${ok}" != "1" ]; then
        echo "❌ firehose services did not all reach healthy (or migrate exit 0)" >&3
        docker compose --profile firehose ps >&3 || true
        for svc in kafka postgres lakekeeper lakekeeper-migrate; do
            echo "---- ${svc} logs ----" >&3
            docker compose logs --tail 40 "${svc}" >&3 || true
        done
        return 1
    fi
}

teardown_file() {
    # Leave the default profile running for later files in `bats .`.
    docker compose --profile firehose stop kafka lakekeeper lakekeeper-migrate postgres >/dev/null 2>&1 || true
    docker compose --profile firehose rm -f kafka lakekeeper lakekeeper-migrate postgres >/dev/null 2>&1 || true
}

@test "firehose-toggle: kafka/lakekeeper/postgres are absent from the default profile" {
    local default_svcs
    local firehose_svcs
    default_svcs="$(docker compose config --services | sort)"
    firehose_svcs="$(docker compose --profile firehose config --services | sort)"
    local name
    for name in kafka lakekeeper postgres; do
        if printf '%s\n' "${default_svcs}" | grep -qx "${name}"; then
            echo "❌ ${name} is in the default profile (toggle is not opt-in)" >&3
            return 1
        fi
        if ! printf '%s\n' "${firehose_svcs}" | grep -qx "${name}"; then
            echo "❌ ${name} missing from --profile firehose service set" >&3
            return 1
        fi
    done
}

#!/usr/bin/env bash
set -euo pipefail

hook_name="$1"
command="${2:-describe}"
root="${CLICKSEC_LAKE_FAULT_ROOT:-/tmp/clicksec-lake-faults}"
run_id="${3:-${CLICKSEC_LAKE_RUN_ID:-unset}}"
key="${hook_name}-${run_id}"
receipt="${root}/${key}.receipt"
release="${root}/${key}.release"

case "${command}" in
    describe)
        echo "${hook_name}: observed-boundary receipt blocks until explicit release"
        ;;
    arm)
        mkdir -p "${root}"
        umask 077
        : >"${root}/${key}.arm"
        ;;
    record)
        mkdir -p "${root}"
        umask 077
        printf 'hook=%s\nrun=%s\n' "${hook_name}" "${run_id}" >"${receipt}.tmp"
        mv "${receipt}.tmp" "${receipt}"
        deadline=$((SECONDS + 120))
        while [ ! -f "${release}" ] && [ "${SECONDS}" -lt "${deadline}" ]; do
            sleep 1
        done
        [ -f "${release}" ] || { echo "release token missing" >&2; exit 1; }
        ;;
    release)
        [ -f "${receipt}" ] || { echo "observed-boundary receipt missing" >&2; exit 1; }
        rm -f "${root}/${key}.arm"
        : >"${release}"
        ;;
    clean)
        [ "${run_id}" != "unset" ] || exit 1
        rm -f "${root}/${key}.arm" "${receipt}" "${release}"
        ;;
    *)
        echo "unknown hook command" >&2
        exit 2
        ;;
esac

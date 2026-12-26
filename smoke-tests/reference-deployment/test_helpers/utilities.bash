# Source, do not fork-copy (A-05 / 02-PATTERNS.md).
_REF_HELPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../otel-collector/test_helpers/utilities.bash
source "${_REF_HELPER_DIR}/../../otel-collector/test_helpers/utilities.bash"

# Supervisor-mode collectors do not print "Everything is ready" (Pitfall 4).
# Poll the product API health endpoint until HTTP 200.
ref_wait_api() {
    local url=$1
    local max_attempts=${2:-300}
    local attempt=0

    echo "🍿 waiting for API ${url}" >&3
    until [ "${attempt}" -ge "${max_attempts}" ]; do
        if curl -fsS -o /dev/null "${url}"; then
            echo "   └→ API is ready" >&3
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 1
    done

    echo "❌ Error: API not ready after ${max_attempts}s at ${url}" >&3
    return 1
}

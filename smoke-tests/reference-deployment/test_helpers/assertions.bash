# Source, do not fork-copy (A-05 / 02-PATTERNS.md).
_REF_HELPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../otel-collector/test_helpers/assertions.bash
source "${_REF_HELPER_DIR}/../../otel-collector/test_helpers/assertions.bash"

# Reference suite publishes ClickHouse native on localhost:29000 (not 9000).
assert_ref_data() {
    _assert_test_data_on_port "29000" "$@"
}

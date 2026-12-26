#!/usr/bin/env bash
# Use the same admission and teardown path for local CI-mode E2E runs.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export CI=true
exec bash "$SCRIPT_DIR/test-e2e.sh" "$@"

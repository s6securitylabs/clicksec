#!/usr/bin/env bash
# Check that a restored ClickSec works and matches the original. Requires Python 3.
set -euo pipefail
exec python3 "$(dirname "$(realpath "$0")")/recovery_check.py" "$@"

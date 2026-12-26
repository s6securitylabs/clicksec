#!/usr/bin/env bash
# Prove that a copy can be restored. Builds a closed-off install and removes it again.
set -euo pipefail
exec python3 "$(dirname "$(realpath "$0")")/recovery_prove.py" "$@"

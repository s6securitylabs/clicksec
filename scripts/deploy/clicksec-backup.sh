#!/usr/bin/env bash
# Complete cold backup; run from the deployment directory. Requires Python 3.
set -euo pipefail
exec python3 "$(dirname "$(realpath "$0")")/recovery.py" backup "$@"

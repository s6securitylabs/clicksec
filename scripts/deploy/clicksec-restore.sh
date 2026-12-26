#!/usr/bin/env bash
# Restore a complete backup; --check validates without stopping services.
set -euo pipefail
exec python3 "$(dirname "$(realpath "$0")")/recovery.py" restore "$@"

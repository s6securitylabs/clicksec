#!/usr/bin/env bash
# Backup for a timer: copy a running ClickSec to another machine. Nothing is stopped.
set -euo pipefail
exec python3 "$(dirname "$(realpath "$0")")/recovery_scheduled.py" "$@"

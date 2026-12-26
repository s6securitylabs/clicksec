#!/usr/bin/env bash
# Two more promises of the guide: a restored install can be backed up again, and
# an install can be put back in place to an earlier moment.
# usage: afterwards.sh WORK_FOLDER   after: KEEP=1 KEEP_RUNNING=1 rehearse.sh WORK_FOLDER ...
set -euo pipefail
work=$(realpath "$1")
deploy=$(realpath "$(dirname "$(realpath "$0")")/../../deploy")
name=${NAME:-ph30} original=$name-original restored=$name-restored
backup=$(find "$work/backups" -maxdepth 1 -name 'clicksec-*' | head -1)
export CLICKSEC_CHECK_EMAIL=owner@example.com CLICKSEC_CHECK_PASSWORD=Rehearsal-only-1!
container() { docker ps -aq --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2"; }
start() { # the databases first, then the rest
  docker start "$(container "$1" db)" "$(container "$1" ch-server)" "$(container "$1" rustfs)" >/dev/null
  healthy "$1" db ch-server rustfs
  docker start "$(container "$1" app)" >/dev/null; healthy "$1" app
  docker start "$(container "$1" otel-collector)" "$(container "$1" otel-collector-edge)" >/dev/null
  healthy "$1" otel-collector otel-collector-edge
}
healthy() {
  local project=$1 service; shift
  for service in "$@"; do
    for _ in $(seq 120); do
      [ "$(docker inspect -f '{{.State.Health.Status}}' "$(container "$project" "$service")")" != healthy ] || continue 2
      sleep 1
    done
    echo "$project $service is not healthy"; return 1
  done
}
halt() { docker ps -q --filter "label=com.docker.compose.project=$1" | xargs -r docker stop -t 60 >/dev/null; }
traces() { docker exec "$(container "$original" ch-server)" clickhouse-client -q 'SELECT count() FROM default.otel_traces'; }

echo '== a restored install can be backed up with the file its restore made'
halt "$original"; start "$restored"
CLICKSEC_PROJECT=$restored CLICKSEC_COMPOSE_FILES=$work/restored/docker-compose.restored.json \
  "$deploy"/clicksec-backup.sh "$work/second-backups"
halt "$restored"

echo '== the original is put back in place'
[ -d "$work/original" ] || mv "$work/original-moved-away" "$work/original"
export CLICKSEC_PROJECT=$original
export CLICKSEC_COMPOSE_FILES=$work/original/docker-compose.yml:$work/original/docker-compose.reference.yml:$work/original/docker-compose.rehearsal.yml
start "$original"
before=$(traces)
docker exec "$(container "$original" ch-server)" clickhouse-client -q 'TRUNCATE TABLE default.otel_traces'
docker exec "$(container "$original" db)" mongosh --quiet hyperdx --eval 'print(db.dashboards.deleteMany({}).deletedCount + " dashboard deleted")'
echo "traces: $before before the accident, $(traces) after it"
"$deploy"/clicksec-restore.sh "$backup" --check
SECONDS=0
"$deploy"/clicksec-restore.sh "$backup"
echo "restore in place took $SECONDS seconds"
echo "traces after the restore: $(traces)"
[ "$(traces)" = "$before" ]
"$deploy"/clicksec-check-restore.sh record "$work/after-in-place.json"
PYTHONPATH=$deploy python3 - "$work" <<'PY'
import json, sys
from pathlib import Path
from recovery_check import content_differences
old, new = (json.loads((Path(sys.argv[1]) / name).read_text())['content']
            for name in ('original.json', 'after-in-place.json'))
lines = content_differences(old, new, sorted(set(old) | set(new)))
print('\n'.join(lines) or 'every setting, dashboard, detection and case is as it was at the backup')
sys.exit(bool(lines))
PY
halt "$original"
mv "$work/original" "$work/original-moved-away"
echo '== both worked'

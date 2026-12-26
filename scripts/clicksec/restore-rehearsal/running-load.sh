#!/usr/bin/env bash
# What does a backup of a running ClickSec cost? Searches and a detection query are timed
# without and with a backup, while numbered logs flow.
# usage: running-load.sh INSTALL_FOLDER PROJECT WORK_FOLDER   after: running-failures.sh or its settings
set -euo pipefail
folder=$(realpath "$1") project=$2 work=$(realpath -m "$3")
here=$(dirname "$(realpath "$0")") deploy=$(realpath "$here/../../deploy")
name=${NAME:-ph30} STORE=$work/store
source "$here/flow.sh"
mkdir -p "$work" "$STORE"
export STORE PYTHONDONTWRITEBYTECODE=1 CLICKSEC_PROJECT=$project CLICKSEC_BACKUP_TO=backup@backups.example.com
export CLICKSEC_BACKUP_SSH=${CLICKSEC_BACKUP_SSH:-$here/stand-in-ssh.py} CLICKSEC_BACKUP_STATE=$work/state
export CLICKSEC_COMPOSE_FILES=$folder/docker-compose.yml:$folder/docker-compose.reference.yml:$folder/docker-compose.rehearsal.yml
: "${CLICKSEC_BACKUP_PUBLIC_KEY:?}"
ch=$(service ch-server)
cat > "$work/queries.sql" <<'SQL'
SELECT Timestamp, ServiceName, Body FROM default.otel_logs WHERE Timestamp > now() - INTERVAL 1 DAY AND hasToken(lower(Body), 'user7') ORDER BY Timestamp DESC LIMIT 200 FORMAT Null;
SELECT toStartOfInterval(Timestamp, INTERVAL 5 MINUTE) AS t, ServiceName, count() FROM default.otel_logs WHERE Timestamp > now() - INTERVAL 1 DAY AND SeverityText = 'ERROR' GROUP BY t, ServiceName ORDER BY t FORMAT Null;
SQL
measure() { # FILE; runs until the file "stop" exists
  while [ ! -e "$work/stop" ]; do
    docker exec -i "$ch" clickhouse-client --time -n < "$work/queries.sql" 2>&1 | paste -sd' ' >> "$1"; sleep 0.5
  done
}
report() { python3 - "$1" "$2" <<'PY'
import statistics, sys
rows = [[float(x) for x in line.split()] for line in open(sys.argv[2]) if len(line.split()) == 2]
for index, kind in enumerate(('search', 'detection query')):
    values = sorted(row[index] for row in rows)
    print(f"  {sys.argv[1]}, {kind}: middle {statistics.median(values)*1000:.0f} ms, 95% below "
          f"{values[int(len(values)*.95)]*1000:.0f} ms, slowest {values[-1]*1000:.0f} ms, {len(values)} times")
PY
}
usage() { # processor and memory of everything that belongs to the backup, once a second
  while [ ! -e "$work/stop" ]; do
    docker ps -q --filter "label=org.clicksec.backup=$project" | xargs -r docker stats --no-stream --format '{{.CPUPerc}} {{.MemUsage}}' 2>/dev/null \
      | awk '{sub("%","",$1); cpu+=$1; m=$2; if (m ~ /GiB/) f=1024; else if (m ~ /KiB/) f=1/1024; else f=1; sub(/[A-Za-z]+/,"",m); mem+=m*f} END {if (NR) print cpu, mem}' >> "$work/usage"
  done
}
rm -f "$work"/{stop,usage,quiet,busy}
echo "rows: $(docker exec "$ch" clickhouse-client -q "SELECT sum(rows), formatReadableSize(sum(bytes_on_disk)) FROM system.parts WHERE active AND database = 'default'")"
flow_start
echo "== $(date +%T) without a backup"
measure "$work/quiet" & sleep "${QUIET:-25}"; touch "$work/stop"; wait; rm "$work/stop"
echo "== $(date +%T) during a backup"
measure "$work/busy" & usage &
"$deploy/clicksec-scheduled-backup.sh" 2> "$work/log" | tee "$work/facts" || { cat "$work/log"; touch "$work/stop"; exit 1; }
touch "$work/stop"; wait
report without "$work/quiet"; report with "$work/busy"
awk '{c+=$1; if ($1>mc) mc=$1; if ($2>mm) mm=$2} END {printf "  backup helpers: processor %.0f%% of one core on average, %.0f%% at most; memory %.0f MB at most\n", c/NR, mc, mm}' "$work/usage"
flow_stop "$work/flow"

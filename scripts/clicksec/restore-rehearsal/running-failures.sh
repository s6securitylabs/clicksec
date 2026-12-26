#!/usr/bin/env bash
# Break a backup of a running ClickSec in every way we know, while numbered logs flow.
# usage: running-failures.sh INSTALL_FOLDER PROJECT WORK_FOLDER [CASE...]
# The install comes from original.sh. The other machine is a folder here.
set -euo pipefail
folder=$(realpath "$1") project=$2 work=$(realpath -m "$3")
shift 3
here=$(dirname "$(realpath "$0")") deploy=$(realpath "$here/../../deploy")
name=${NAME:-ph30} STORE=$work/store
source "$here/flow.sh"
mkdir -p "$work" "$STORE"
export STORE PYTHONDONTWRITEBYTECODE=1 CLICKSEC_PROJECT=$project CLICKSEC_BACKUP_TO=backup@backups.example.com
export CLICKSEC_BACKUP_SSH=$here/stand-in-ssh.py CLICKSEC_BACKUP_STATE=$work/state
export CLICKSEC_COMPOSE_FILES=$folder/docker-compose.yml:$folder/docker-compose.reference.yml:$folder/docker-compose.rehearsal.yml
image=$(docker inspect -f '{{.Image}}' "$(service app)")
CLICKSEC_BACKUP_PUBLIC_KEY=$(docker run --rm --log-driver none --pull never --network none --memory 64m --entrypoint sh "$image" -c \
  '/opt/clicksec/bin/age-keygen 2>/dev/null | /opt/clicksec/bin/age-keygen -y')
export CLICKSEC_BACKUP_PUBLIC_KEY
failed=0
backup() { "$deploy/clicksec-scheduled-backup.sh" "$@" > "$work/out" 2>&1; }
status() { python3 -c "import json,sys;s=json.load(open('$work/state/status/backup-status.json'));print(*(s.get(k) for k in sys.argv[1:]))" "$@"; }
held() { docker exec "$(service ch-server)" sh -c 'ls /var/lib/clickhouse/shadow 2>/dev/null | grep -c clicksec_ || true'; }
again() { rm -f "$work/state/piece-names.key"; }  # Forget the names, so that everything is sent again.
expect() { # DESCRIPTION WANTED FOUND
  if [ "$2" = "$3" ]; then echo "  ok: $1 ($3)"; else echo "  FAILED: $1: expected '$2', found '$3'"; failed=1; fi
}
after() { # REASON_OR_STEP_FIELDS...
  tail -1 "$work/out" | cut -c1-200 | sed 's/^/  it said: /'
  expect 'no parts are held' 0 "$(held)"
  expect 'no helper is left' 0 "$(docker ps -q --filter "label=org.clicksec.backup=$project" | wc -l)"
  expect 'the good copies are still there and whole' "$good" "$(python3 "$deploy/clicksec-backup-receiver.py" check "$STORE" | grep -c 'is whole')"
  expect 'the last good time in the status' "$good_at" "$(status lastGoodAt)"
}
half_way() { # Wait until parts are held and data flows.
  for _ in $(seq 200); do [ "$(held)" = 0 ] || return 0; sleep 0.1; done; echo '  FAILED: no parts were held'; failed=1
}
case_killed() {
  echo "== $(date +%T) killed outright (kill -9) half-way"
  again; export KB_PER_SECOND=1000
  setsid "$deploy/clicksec-scheduled-backup.sh" > "$work/out" 2>&1 & pid=$!
  half_way; kill -9 $pid; wait $pid 2>/dev/null || true; sleep 18
  expect 'no parts are held 18 seconds later' 0 "$(held)"
  expect 'the status cannot know yet' running "$(status state)"
  unset KB_PER_SECOND; "$deploy/clicksec-scheduled-backup.sh" --clean > "$work/out" 2>&1
  expect 'after the clean-up command' 'failed killed' "$(status state reason)"
  after
}
case_stopped() {
  echo "== $(date +%T) stopped with a normal kill half-way"
  again; export KB_PER_SECOND=1000
  "$deploy/clicksec-scheduled-backup.sh" > "$work/out" 2>&1 & pid=$!
  half_way; kill $pid; wait $pid || true; unset KB_PER_SECOND
  expect 'the status' failed "$(status state)"; after
}
case_lost() {
  echo "== $(date +%T) the connection is lost"
  again; BREAK_AFTER_KB=3000 backup && failed=1
  expect 'the status' 'failed copying the events' "$(status state failedStep)"; after
}
case_unreachable() {
  echo "== $(date +%T) the other machine cannot be reached"
  CLICKSEC_BACKUP_SSH='ssh -p 9' CLICKSEC_BACKUP_TO=backup@127.0.0.1 backup && failed=1
  expect 'the status' 'failed connecting to the other machine' "$(status state failedStep)"; after
}
case_full_there() {
  echo "== $(date +%T) the disk of the other machine is really full"
  # Below zero turns off the receiver's own check of the free space, so the disk itself says no.
  again; DISK_MB=1 SPARE_GB=-1 backup && failed=1
  expect 'the status' 'failed copying the events' "$(status state failedStep)"
  expect 'the reason' 1 "$(tail -1 "$work/out" | grep -c 'No space left on device')"
  expect 'the good copies on the full disk are whole' "$good" "$(grep -c 'is whole' "$STORE.full")"; after
}
case_spare_there() {
  echo "== $(date +%T) the other machine keeps some space free"
  again; SPARE_GB=9000 backup && failed=1
  expect 'the status' 'failed copying the events' "$(status state failedStep)"; after
}
case_tight_here() {
  echo "== $(date +%T) the disk of this server gets tight during the backup"
  again; export KB_PER_SECOND=1000
  free=$(docker run --rm --pull never --memory 64m --network none -v /data --entrypoint df "$image" -Pk /data | awk 'END {print $4}')
  CLICKSEC_BACKUP_MIN_FREE_GB=$(python3 -c "print($free / 2**20 - 0.5)") "$deploy/clicksec-scheduled-backup.sh" > "$work/out" 2>&1 & pid=$!
  half_way
  docker run --rm --pull never --memory 300m --network none --user 0 -v "$name-filler:/data" --entrypoint dd "$image" if=/dev/zero of=/data/fill bs=1M count=800 conv=fsync 2>/dev/null
  wait $pid && failed=1; docker volume rm "$name-filler" >/dev/null
  expect 'the status' 'failed disk nearly full' "$(status state reason)"; after
}
case_merging() {
  echo "== $(date +%T) merging replaces the parts that are held"
  # ClickHouse keeps replaced parts for eight minutes by itself. Here they go at once,
  # so that only the backup still holds them.
  sql() { docker exec "$(service ch-server)" clickhouse-client -q "$1"; }
  sql 'ALTER TABLE default.otel_logs MODIFY SETTING old_parts_lifetime = 1, cleanup_delay_period = 1, max_cleanup_delay_period = 1'
  again
  CLICKSEC_BACKUP_MAX_EXTRA_GB=0.0002 KB_PER_SECOND=100 "$deploy/clicksec-scheduled-backup.sh" > "$work/out" 2>&1 & pid=$!
  half_way
  for _ in $(seq 60); do
    kill -0 $pid 2>/dev/null || break; sql 'OPTIMIZE TABLE default.otel_logs FINAL'; sleep 1
  done
  wait $pid && failed=1
  sql 'ALTER TABLE default.otel_logs RESET SETTING old_parts_lifetime, cleanup_delay_period, max_cleanup_delay_period'
  expect 'the status' 'failed too much extra space' "$(status state reason)"; after
}
case_two() {
  echo "== $(date +%T) two at once"
  "$deploy/clicksec-scheduled-backup.sh" > "$work/first" 2>&1 & pid=$!
  sleep 1.5; backup && failed=1; tail -1 "$work/out"; wait $pid
  expect 'the first one' ok "$(status state)"
}

flow_start
echo "== $(date +%T) a good copy"
backup || { cat "$work/out"; exit 1; }
good=1 good_at=$(status lastGoodAt); expect 'state' ok "$(status state)"
# The wait for the queue is not what these cases are about.
export CLICKSEC_BACKUP_QUEUE_WAIT_SECONDS=1

[ $# -gt 0 ] || set -- killed stopped lost unreachable full_there spare_there tight_here merging two
for one; do "case_$one"; done

echo "== $(date +%T) the logs meanwhile"
flow_stop "$work/flow" || failed=1
[ $failed = 0 ] && echo ALL PASSED || { echo SOME FAILED; exit 1; }

#!/usr/bin/env bash
# The whole restore test on made-up data: build an install, back it up, stop it,
# rebuild it from the backup alone, and check the copy.
# usage: rehearse.sh WORK_FOLDER EVIDENCE_FOLDER [published|isolated]
# Needs APP_IMAGE and COLLECTOR_IMAGE (local images), 2 GB of memory and 3 GB of disk.
# KEEP=1 leaves the backup in WORK_FOLDER for failures.sh.
set -euo pipefail
work=$(realpath -m "$1") evidence=$(realpath -m "$2") mode=${3:-published}
here=$(dirname "$(realpath "$0")") deploy=$(realpath "$here/../../deploy")
name=${NAME:-ph30} original=$name-original restored=$name-restored
old_port=${OLD_PORT:-18030} new_port=${NEW_PORT:-18031}
[ ! -e "$work" ] || { echo "$work already exists" >&2; exit 1; }
mkdir -p "$work" "$evidence"

remove() {
  docker ps -aq --filter "label=com.docker.compose.project=$1" | xargs -r docker rm -f -v >/dev/null
  docker volume ls -q --filter "label=com.docker.compose.project=$1" | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter "label=com.docker.compose.project=$1" | xargs -r docker network rm >/dev/null
}
finish() {
  code=$?
  if [ $code != 0 ]; then
    for project in "$original" "$restored"; do
      for id in $(docker ps -aq --filter "label=com.docker.compose.project=$project"); do
        docker logs --tail 40 "$id" > "$evidence/failed-$(docker inspect -f '{{.Name}}' "$id" | tr -d /).log" 2>&1 || true
      done
    done
  fi
  [ -n "${KEEP_RUNNING:-}" ] || { remove "$original"; remove "$restored"; }
  [ -n "${KEEP:-}" ] || rm -rf "$work"
  exit $code
}
trap finish EXIT
step() { echo; echo "== $(date +%T) $*"; }
container() { docker ps -aq --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2"; }
events() { docker exec "$(container "$1" ch-server)" clickhouse-client -q "$2"; }

export CLICKSEC_CHECK_EMAIL=owner@example.com CLICKSEC_CHECK_PASSWORD=Rehearsal-only-1!

step "commit $(git -C "$here" rev-parse HEAD), $APP_IMAGE, $COLLECTOR_IMAGE, mode $mode"
step 'make the original install'
"$here"/original.sh "$work/original" "$original" "$old_port"
export CLICKSEC_COMPOSE_FILES=$work/original/docker-compose.yml:$work/original/docker-compose.reference.yml:$work/original/docker-compose.rehearsal.yml
CLICKSEC_PROJECT=$original "$deploy"/clicksec-check-restore.sh record "$work/original.json"
node "$here"/screenshots.mjs "http://localhost:$old_port" "$evidence/original"

step 'add events past their expiry date, and hold five more in the collector queue'
# ClickHouse would drop these within minutes. The copy must still match the original.
events "$original" 'SYSTEM STOP MERGES'
events "$original" "INSERT INTO default.otel_logs (Timestamp, ServiceName, Body) SELECT now64(9) - toIntervalDay(90), 'expired', toString(number) FROM numbers(1000)"
ch=$(container "$original" ch-server)
docker network disconnect "${original}_internal" "$ch"
key=$(sed -n 's/^EDGE_INGESTION_API_KEY=//p' "$work/original/.env")
KEY=$key SEND="docker exec -i $(container "$original" app)" node "$here"/fill.mjs send 5
sleep 4

step 'back up'
(
  # Give ClickHouse its network back only when the collectors have stopped.
  while [ "$(docker inspect -f '{{.State.Running}}' "$ch")" = true ]; do sleep 0.2; done
  docker network connect --alias ch-server "${original}_internal" "$ch"
) &
SECONDS=0
backup=$(CLICKSEC_PROJECT=$original CLICKSEC_BACKUP_DIRECTORY=$work/backups "$deploy"/clicksec-backup.sh)
echo "backup took $SECONDS seconds"
wait
cat "$work/backups/status/backup-status.json"
ls -l "$backup"

step 'stop the original and move its files out of reach'
docker ps -q --filter "label=com.docker.compose.project=$original" | xargs docker stop -t 60 >/dev/null
mv "$work/original" "$work/original-moved-away"
unset CLICKSEC_COMPOSE_FILES

step 'restore to a new project, network, volumes and folder'
if [ "$mode" = isolated ]; then
  options=(--isolated)
else
  options=(--publish "app:8080=127.0.0.1:$new_port" --address "http://localhost:$new_port")
fi
SECONDS=0
CLICKSEC_PROJECT=$restored "$deploy"/clicksec-restore.sh "$backup" --new-host "$work/restored" "${options[@]}"
echo "restore took $SECONDS seconds"
echo 'what the copy uses, and proof that none of it belongs to the original:'
docker ps -q --filter "label=com.docker.compose.project=$restored" | xargs docker inspect \
  -f '{{.Name}} {{range .Mounts}}{{.Type}}:{{or .Name .Source}} {{end}}{{range $k, $v := .NetworkSettings.Networks}}network:{{$k}}{{end}}' \
  | sed "s#$work#WORK#g" | tee "$work/mounts"
! grep -q "$original\|WORK/original" "$work/mounts"

step 'check the copy'
SECONDS=0
"$deploy"/clicksec-check-restore.sh compare "$work/restored" --original "$work/original.json" --result "$evidence/checks.json"
echo "checks took $SECONDS seconds"

step 'the five queued events, sent before the backup, arrive in the copy'
for _ in $(seq 30); do
  queued=$(events "$restored" "SELECT count() FROM default.otel_logs WHERE ServiceName = 'sign-in-test' AND Timestamp > now() - INTERVAL 1 HOUR AND Body LIKE '%failed sign-in 4 %'")
  [ "$queued" = 0 ] || break; sleep 2
done
echo "arrived: $queued (only the queued batch had an event with the number 4)"
[ "$queued" -ge 1 ]

step 'the restored detection finds new failed sign-ins on its own schedule'
if [ "$mode" = isolated ]; then
  address=http://$(docker inspect -f '{{(index .NetworkSettings.Networks "'"$restored"'_internal").IPAddress}}' "$(container "$restored" app)"):8080
  docker exec "$(container "$restored" app)" node -e "
    const s = require('net').connect({ host: '1.1.1.1', port: 443, timeout: 4000 });
    s.on('connect', () => { console.log('REACHED the internet'); process.exit(1) });
    for (const e of ['error', 'timeout']) s.on(e, () => { console.log('the copy cannot reach the internet'); process.exit(0) })"
else
  address=http://localhost:$new_port
fi
KEY=$key SEND="docker exec -i $(container "$restored" app)" URL=$address/api node "$here"/fill.mjs detects
if [ "$mode" = isolated ]; then
  SEND_TO=${address#http://} node "$here"/screenshots.mjs "http://localhost:$old_port" "$evidence/restored"
else
  node "$here"/screenshots.mjs "$address" "$evidence/restored"
fi

step 'memory and disk used by the copy'
docker ps -q --filter "label=com.docker.compose.project=$restored" | xargs docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'
du -sm "$backup" | cut -f1 | sed 's/$/ MB backup/'
step 'finished: everything passed'

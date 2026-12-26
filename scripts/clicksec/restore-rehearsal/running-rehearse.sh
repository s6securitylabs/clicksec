#!/usr/bin/env bash
# The nightly copy from beginning to end on made-up data: copy a running install while logs
# flow and people work, clear old copies, and rebuild it twice from the other machine.
# usage: running-rehearse.sh INSTALL_FOLDER PROJECT WORK_FOLDER EVIDENCE_FOLDER
# The install comes from original.sh. It is stopped for the restores, and started again.
set -euo pipefail
folder=$(realpath "$1") project=$2 work=$(realpath -m "$3") evidence=$(realpath -m "$4")
here=$(dirname "$(realpath "$0")") deploy=$(realpath "$here/../../deploy")
name=${NAME:-ph30} copy=${NAME:-ph30}-copy STORE=$work/store port=${NEW_PORT:-18031}
source "$here/flow.sh"
mkdir -p "$work" "$STORE" "$evidence"
image=$(docker inspect -f '{{.Image}}' "$(service app)")
# Two keys, for tests only. The second is added after the first copy.
for one in private-key second-key; do
  (umask 077; docker run --rm --log-driver none --pull never --network none --memory 64m \
    --entrypoint /opt/clicksec/bin/age-keygen "$image" > "$work/$one" 2>/dev/null)
  chmod 600 "$work/$one"
done
CLICKSEC_BACKUP_PUBLIC_KEY=$(sed -n 's/^# public key: //p' "$work/private-key")
export CLICKSEC_BACKUP_PUBLIC_KEY STORE PYTHONDONTWRITEBYTECODE=1 CLICKSEC_BACKUP_STATE=$work/state
export CLICKSEC_BACKUP_HELPER_IMAGE=$image CLICKSEC_CHECK_EMAIL=owner@example.com CLICKSEC_CHECK_PASSWORD=Rehearsal-only-1!
files=$folder/docker-compose.yml:$folder/docker-compose.reference.yml:$folder/docker-compose.rehearsal.yml
receiver=("$deploy/clicksec-backup-receiver.py")
remove() {
  docker ps -aq --filter "label=com.docker.compose.project=$copy" | xargs -r docker rm -f -v >/dev/null
  docker volume ls -q --filter "label=com.docker.compose.project=$copy" | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter "label=com.docker.compose.project=$copy" | xargs -r docker network rm >/dev/null
  rm -rf "$work/copy"
}
start_original() {
  for tier in 'db ch-server rustfs' app 'otel-collector otel-collector-edge'; do
    for one in $tier; do docker start "$(service "$one")" >/dev/null; done
    for one in $tier; do until [ "$(docker inspect -f '{{.State.Health.Status}}' "$(service "$one")")" = healthy ]; do sleep 1; done; done
  done
}
finish() { code=$?; [ $code = 0 ] || for id in $(docker ps -aq --filter "label=com.docker.compose.project=$copy"); do docker logs --tail 30 "$id" > "$evidence/failed-$id.log" 2>&1; done
  touch "$work/stop"; docker rm -f -v "$name-sender" >/dev/null 2>&1 || true; remove; start_original; exit $code; }
trap finish EXIT
step() { echo; echo "== $(date +%T) $*"; }
backup() { CLICKSEC_PROJECT=$project CLICKSEC_COMPOSE_FILES=$files CLICKSEC_BACKUP_TO=backup@backups.example.com \
  CLICKSEC_BACKUP_SSH=$here/stand-in-ssh.py "$deploy/clicksec-scheduled-backup.sh"; }
in_copy() { docker ps -aq --filter "label=com.docker.compose.project=$copy" --filter "label=com.docker.compose.service=$1"; }
step "commit $(git -C "$here" rev-parse HEAD)"
step 'the first copy, for one key'
backup | tee "$work/first"
first=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['copy'])" "$work/first")
CLICKSEC_BACKUP_PUBLIC_KEY="$CLICKSEC_BACKUP_PUBLIC_KEY $(sed -n 's/^# public key: //p' "$work/second-key")"
step 'a daily copy, while logs flow and somebody makes secrets, detections and cases'
rm -f "$work/stop"; flow_start
URL=$(docker port "$(service app)" 8080/tcp | head -1); export URL=http://$URL/api
node "$here/fill.mjs" during "$work/stop" > "$work/made" & maker=$!
sleep 3; backup | tee "$work/second"; sleep 3; touch "$work/stop"; wait $maker
second=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['copy'])" "$work/second")
flow_stop "$work/flow"
step 'one more daily copy; before it, note what ClickSec shows'
CLICKSEC_PROJECT=$project "$deploy/clicksec-check-restore.sh" record "$work/original.json"
backup
step 'stop the original and move its files out of reach'
key=$(sed -n 's/^EDGE_INGESTION_API_KEY=//p' "$folder/.env")
docker ps -q --filter "label=com.docker.compose.project=$project" | xargs docker stop -t 60 >/dev/null

step "restore the copy that was made while things changed ($second), closed off"
CLICKSEC_PROJECT=$copy "$deploy/clicksec-restore.sh" "$STORE" --key - --copy "$second" --new-host "$work/copy" --isolated < "$work/private-key"
address=http://$(docker inspect -f '{{(index .NetworkSettings.Networks "'"$copy"'_internal").IPAddress}}' "$(in_copy app)"):8080
URL=$address/api node "$here/fill.mjs" whole "$work/made"
docker exec "$(in_copy ch-server)" clickhouse-client -q "SELECT ServiceName, Body FROM default.otel_logs WHERE ServiceName LIKE '$flow-%'" > "$work/flow.copy"
python3 - "$work" "$flow" <<'PY'
import collections, datetime, json, sys
work, flow = sys.argv[1:]
sent = [json.loads(line) for line in open(work + '/flow')]
held = collections.Counter(tuple(line.rstrip('\n').split('\t')) for line in open(work + '/flow.copy'))
up_to = json.load(open(work + '/second'))['logsCompleteUpTo']
moment = datetime.datetime.fromisoformat(up_to.replace('Z', '+00:00')).timestamp() * 1000
before = [item for item in sent if item['done'] <= moment]
missing = sum((flow + '-' + item['kind'], str(item['number'])) not in held for item in before)
twice = sum(count > 1 for count in held.values())
print(f'{len(before)} logs were accepted before {up_to}: {missing} of them are missing; '
      f'{sum(held.values()) - len(before) + missing} later ones are in the copy too; {twice} are there twice')
sys.exit(bool(missing or twice or not before))
PY
"$deploy/clicksec-check-restore.sh" compare "$work/copy" --result "$evidence/checks-closed-off.json"
remove

step "the copy from before the second key ($first): only the first key opens it"
"$deploy/clicksec-prove-backup.sh" "$STORE" --key "$work/private-key" --copy "$first"
if "$deploy/clicksec-prove-backup.sh" "$STORE" --key "$work/second-key" --copy "$first"; then echo 'FAILED: the second key opened it'; exit 1; fi

step 'the other machine clears: make all but the newest copy 60 and 59 days old'
python3 - "$STORE" <<'PY'
import datetime, json, os, sys
from pathlib import Path
store = Path(sys.argv[1]); copies = sorted((store / 'copies').iterdir())
needed = set(json.loads(copies[-1].read_text())['pieces'])
for age, path in zip((60, 59), copies[:-1]):
    path.rename(path.with_name((datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=age)).strftime('%Y%m%dT%H%M%SZ') + '.json'))
for path in (store / 'pieces').glob('??/*'):
    old = path.stat().st_mtime - 59 * 86400
    os.utime(path, (old, old))
print(len(copies), 'copies;', len(needed), 'pieces are needed by the newest one')
PY
"${receiver[@]}" clear "$STORE"; "${receiver[@]}" check "$STORE"; "${receiver[@]}" list "$STORE"
step 'restore the daily copy that is left with the second key, with published ports'
CLICKSEC_PROJECT=$copy "$deploy/clicksec-restore.sh" "$STORE" --key "$work/second-key" --new-host "$work/copy" \
  --publish "app:8080=127.0.0.1:$port" --address "http://localhost:$port"
"$deploy/clicksec-check-restore.sh" compare "$work/copy" --original "$work/original.json" --result "$evidence/checks-published.json"
KEY=$key SEND="docker exec -i $(in_copy app)" URL=http://localhost:$port/api node "$here/fill.mjs" detects
[ -n "${NO_PICTURES:-}" ] || node "$here/screenshots.mjs" "http://localhost:$port" "$evidence/restored"
step 'finished: everything passed'

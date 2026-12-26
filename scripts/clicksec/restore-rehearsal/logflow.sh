#!/usr/bin/env bash
# Does a backup stop logs from arriving, and up to which moment is the copy complete?
# usage: logflow.sh WORK_FOLDER   after: KEEP=1 KEEP_RUNNING=1 rehearse.sh WORK_FOLDER ...
set -euo pipefail
work=$(realpath "$1")
here=$(dirname "$(realpath "$0")") deploy=$(realpath "$here/../../deploy")
name=${NAME:-ph30} original=$name-original copy=$name-flow
flow=flow-$(date +%s)  # so that logs of an earlier run are not counted
container() { docker ps -aq --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2"; }
healthy() {
  for _ in $(seq 120); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$(container "$original" "$1")")" != healthy ] || return 0
    sleep 1
  done
  echo "$1 is not healthy"; return 1
}
numbers() { docker exec "$(container "$1" ch-server)" clickhouse-client -q "SELECT ServiceName, Body FROM default.otel_logs WHERE ServiceName LIKE '$flow-%'"; }
finish() {
  docker rm -f -v "$name-sender" >/dev/null 2>&1 || true
  docker ps -q --filter "label=com.docker.compose.project=$original" | xargs -r docker stop -t 60 >/dev/null
  docker ps -aq --filter "label=com.docker.compose.project=$copy" | xargs -r docker rm -f -v >/dev/null
  docker volume ls -q --filter "label=com.docker.compose.project=$copy" | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter "label=com.docker.compose.project=$copy" | xargs -r docker network rm >/dev/null
  [ ! -d "$work/original" ] || mv "$work/original" "$work/original-moved-away"
}
trap finish EXIT
[ -d "$work/original" ] || mv "$work/original-moved-away" "$work/original"
folder=$work/original
docker ps -q --filter "label=com.docker.compose.project=$name-restored" | xargs -r docker stop -t 60 >/dev/null
for tier in 'db ch-server rustfs' app 'otel-collector otel-collector-edge'; do
  for service in $tier; do docker start "$(container "$original" "$service")" >/dev/null; done
  for service in $tier; do healthy "$service"; done
done

echo '== how fast the events are read when they are counted (for estimates)'
docker exec "$(container "$original" ch-server)" clickhouse-client --time -q \
  'SELECT count(), sum(cityHash64(*)) FROM default.otel_logs' 2>&1 | paste -sd' '

echo '== numbered logs through the gateway, before, during and after a backup'
key=$(sed -n 's/^EDGE_INGESTION_API_KEY=//p' "$folder/.env")
image=$(docker inspect -f '{{.Image}}' "$(container "$original" app)")
KEY=$key FLOW=$flow docker run -d --pull never --name "$name-sender" --memory 100m --network "${original}_internal" \
  -e KEY -e FLOW -v "$here/logflow.mjs:/tmp/logflow.mjs:ro" --entrypoint node "$image" /tmp/logflow.mjs >/dev/null
sleep 10
docker logs "$name-sender" 2>&1 | grep '"accepted":true' >/dev/null || { echo 'no log is accepted'; docker logs --tail 5 "$name-sender"; exit 1; }
export CLICKSEC_COMPOSE_FILES=$folder/docker-compose.yml:$folder/docker-compose.reference.yml:$folder/docker-compose.rehearsal.yml
backup=$(CLICKSEC_PROJECT=$original "$deploy"/clicksec-backup.sh "$work/flow-backups")
unset CLICKSEC_COMPOSE_FILES
sleep 15
docker exec "$name-sender" touch /tmp/stop
docker wait "$name-sender" >/dev/null
docker logs "$name-sender" > "$work/flow.sent"
sleep 15
numbers "$original" > "$work/flow.original"
docker ps -q --filter "label=com.docker.compose.project=$original" | xargs docker stop -t 60 >/dev/null

echo '== what the copy holds'
CLICKSEC_PROJECT=$copy "$deploy"/clicksec-restore.sh "$backup" --new-host "$work/flow-copy" --isolated 2>&1 | grep -v ' volume '
sleep 15
numbers "$copy" > "$work/flow.copy"
python3 - "$work" "$flow" <<'PY'
import collections, json, sys
from pathlib import Path
work = Path(sys.argv[1])
sent = [json.loads(line) for line in (work / 'flow.sent').read_text().splitlines()]
def stored(name):
    return collections.Counter(tuple(line.split('\t')) for line in (work / name).read_text().splitlines())
original, copy = stored('flow.original'), stored('flow.copy')
start = min(item['sent'] for item in sent)
at = lambda moment: f'{(moment - start) / 1000:.1f} s'
for kind in ('once', 'retry'):
    rows = sorted((item for item in sent if item['kind'] == kind), key=lambda item: item['number'])
    key = lambda item: (sys.argv[2] + '-' + kind, str(item['number']))
    refused = [item for item in rows if not item['accepted']]
    print(f"{kind}: {len(rows)} sent, {len(refused)} refused, "
          f"{sum(key(i) in original for i in rows)} in the original, "
          f"{sum(original[key(i)] > 1 for i in rows)} there twice, "
          f"{sum(i['accepted'] and key(i) not in original for i in rows)} accepted but lost")
    if refused:
        print(f"  refused from {at(refused[0]['sent'])} to {at(refused[-1]['sent'])} after the first log")
    else:
        print(f"  longest wait for one log: {max(i['done'] - i['sent'] for i in rows) / 1000:.1f} s")
    held = [item for item in rows if key(item) in copy]
    last = held[-1]
    gaps = [i for i in rows if i['number'] <= last['number'] and i['accepted'] and key(i) not in copy]
    print(f"  the copy holds {len(held)}, the last one sent at {at(last['sent'])}, "
          f"with {len(gaps)} accepted logs missing before it")
PY

# Numbered logs through the gateway while something else happens. To be sourced.
# Needs: name, project, folder (of the install) and here.
flow=flow-$(date +%s)
service() { docker ps -aq --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1"; }
# When each service began, and which processes the gateway runs: its agent can restart alone.
running_since() {
  for one in otel-collector otel-collector-edge app ch-server db; do
    docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' "$(service $one)"
  done
  # Without the short commands of health checks and measurements.
  docker top "$(service otel-collector)" -eo pid,comm | grep -vE ' (wget|cat|awk|runc.*)$' | sort
}
flow_start() {
  local key image
  key=$(sed -n 's/^EDGE_INGESTION_API_KEY=//p' "$folder/.env")
  image=$(docker inspect -f '{{.Image}}' "$(service app)")
  docker rm -f -v "$name-sender" >/dev/null 2>&1 || true
  KEY=$key FLOW=$flow SIZE=${SIZE:-10} HARD=${HARD:-} docker run -d --pull never --name "$name-sender" --memory 200m \
    --network "${project}_internal" -e KEY -e FLOW -e SIZE -e HARD -v "$here/logflow.mjs:/tmp/logflow.mjs:ro" \
    --entrypoint node "$image" /tmp/logflow.mjs >/dev/null
  sleep 5
  docker logs "$name-sender" 2>&1 | grep '"accepted":true' >/dev/null || { echo 'no log is accepted'; return 1; }
  connections=$(running_since)
}
flow_stop() {
  docker exec "$name-sender" touch /tmp/stop
  docker wait "$name-sender" >/dev/null
  docker logs "$name-sender" > "$1" 2>/dev/null
  docker rm -f -v "$name-sender" >/dev/null
  # Logs that still wait in the gateway are late, not lost.
  local waiting since=$SECONDS
  while waiting=$(docker exec "$(service otel-collector)" wget -qO- http://127.0.0.1:8888/metrics 2>/dev/null \
      | awk '/^otelcol_exporter_queue_size/ {sum += $NF} END {print NR ? sum + 0 : "unknown"}'); [ "$waiting" != 0 ]; do
    [ $((SECONDS - since)) -lt 300 ] || { echo "after 5 minutes the gateway still holds: $waiting"; break; }
    sleep 2
  done
  sleep 12
  echo "the queue of the gateway was empty after $((SECONDS - since - 12)) s"
  docker exec "$(service ch-server)" clickhouse-client -q "SELECT ServiceName, Body FROM default.otel_logs WHERE ServiceName LIKE '$flow-%'" > "$1.stored"
  [ "$connections" = "$(running_since)" ] \
    && echo 'no service was stopped or started again' || echo 'A SERVICE WAS RESTARTED'
  python3 - "$1" "$flow" <<'PY'
import collections, json, sys
sent = [json.loads(line) for line in open(sys.argv[1])]
stored = collections.Counter(tuple(line.rstrip('\n').split('\t')) for line in open(sys.argv[1] + '.stored'))
key = lambda item: (sys.argv[2] + '-' + item['kind'], str(item['number']))
total = 0
for kind, name in (('once', 'senders that try once'), ('retry', 'senders that try again')):
    logs = [item for item in sent if item['kind'] == kind]
    refused = sum(not item['accepted'] for item in logs)
    lost = sum(item['accepted'] and key(item) not in stored for item in logs)
    twice = sum(stored[key(item)] > 1 for item in logs)
    seconds = (max(item['sent'] for item in logs) - min(item['sent'] for item in logs)) / 1000
    total += refused + lost + twice
    print(f"{name}: {len(logs)} logs in {seconds:.0f} s ({len(logs) / seconds:.0f} a second): {refused} refused, "
          f"{lost} lost, {twice} there twice, longest wait {max(item['done'] - item['sent'] for item in logs) / 1000:.2f} s")
sys.exit(bool(total))
PY
}

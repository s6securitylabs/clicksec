#!/usr/bin/env bash
# Regression check for ClickHouse #122687: Map-subcolumn filters must keep working while an empty
# Wide part left by a TTL drop is active. Starts a throwaway, network-isolated ClickHouse with the
# repository's users.xml, recreates the otel_logs-shaped condition and runs the affected query shapes.
# Usage: scripts/clicksec/check-clickhouse-empty-part-subcolumns.sh [image]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="${1:-$(sed -n 's/^ *image: *\(clickhouse\/clickhouse-server:[^ ]*\).*/\1/p' "$ROOT/docker-compose.yml" | head -1)}"
NAME="clicksec-ch-emptypart-$$"
trap 'docker rm -f -v "$NAME" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$NAME" --network none --memory 1g \
  -e CLICKHOUSE_SKIP_USER_SETUP=1 \
  -v "$ROOT/docker/clickhouse/local/users.xml:/etc/clickhouse-server/users.d/zz-clicksec-profile.xml:ro" \
  "$IMAGE" >/dev/null
for _ in $(seq 1 60); do docker exec "$NAME" clickhouse-client -q 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
CH() { docker exec -i "$NAME" clickhouse-client "$@"; }
echo "ClickHouse $(CH -q 'SELECT version()') ($IMAGE), query_plan_optimize_prewhere=$(CH -q "SELECT getSetting('query_plan_optimize_prewhere')")"
CH --multiquery <<'SQL'
CREATE TABLE t (Timestamp DateTime64(9), ServiceName LowCardinality(String),
  ResourceAttributes Map(LowCardinality(String), String), LogAttributes Map(LowCardinality(String), String))
ENGINE = MergeTree PARTITION BY toDate(Timestamp) ORDER BY (ServiceName, Timestamp)
TTL toDateTime(Timestamp) + toIntervalDay(7)
SETTINGS ttl_only_drop_parts = 1, min_bytes_for_wide_part = 0, merge_with_ttl_timeout = 0, remove_empty_parts = 0;
SYSTEM STOP MERGES t;
INSERT INTO t VALUES (now64(9) - INTERVAL 9 DAY, 'old', {'host.name':'a'}, {'event.channel':'x'});
INSERT INTO t VALUES (now64(9), 'new', {'host.name':'h1'}, {'event.channel':'c1'});
SYSTEM START MERGES t;
OPTIMIZE TABLE t FINAL;
SQL
EMPTY=$(CH -q "SELECT count() FROM system.parts WHERE table='t' AND active AND rows=0 AND part_type='Wide'")
[ "$EMPTY" -ge 1 ] || { echo "setup did not leave an empty Wide part; check is inconclusive" >&2; exit 2; }
fail=0
check() {
  if out=$(CH -q "$2" 2>&1) && [ "$out" = "$3" ]; then echo "ok   $1"
  else echo "FAIL $1: $(echo "$out" | grep -o 'while reading prefix of column [^)]*\|Code: [0-9]*' | head -1)"; fail=1; fi
}
check resource_eq  "SELECT count() FROM t WHERE ResourceAttributes['host.name']='h1'" 1
check log_eq       "SELECT count() FROM t WHERE LogAttributes['event.channel']='c1'" 1
check map_contains "SELECT count() FROM t WHERE mapContains(LogAttributes,'event.channel')" 1
check in_list      "SELECT count() FROM t WHERE ResourceAttributes['host.name'] IN ('h1','zz')" 1
check select_key   "SELECT ResourceAttributes['host.name'] FROM t WHERE ServiceName='new'" h1
check argmax_key   "SELECT argMax(ServiceName, tuple(Timestamp, LogAttributes['event.channel'])) FROM t WHERE ServiceName='new'" new
exit $fail

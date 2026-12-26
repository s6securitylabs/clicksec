#!/usr/bin/env bash
# Create the default ClickHouse tables when the CI stack runs without the
# collector, which normally creates them from these same files.
set -euo pipefail

ci_project=${1:?CI compose project is required}
compose_file=${COMPOSE_FILE:-./docker-compose.ci.yml}
compose=(docker compose -p "$ci_project" -f "$compose_file")

if grep -q 'otel-collector' "$compose_file"; then
  echo 'The collector creates the ClickHouse tables'
  exit 0
fi

ready=false
for _attempt in $(seq 1 120); do
  if "${compose[@]}" exec -T ch-server clickhouse-client -q 'SELECT 1' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 0.5
done
if [[ $ready != true ]]; then
  echo 'ClickHouse did not become ready for the test tables' >&2
  exit 1
fi

for file in docker/otel-collector/schema/seed/*.sql; do
  # Like the collector's migrate command on this ClickHouse version: skip the
  # variants for servers before 26.2, and the PromQL table, which is off here.
  case "$file" in *_compat.sql | *_timeseries.sql) continue ;; esac
  # The same values the CI collector uses: database default, kept for 87600h.
  sed -e 's/\${DATABASE}/default/g' -e 's/\${TABLES_TTL}/toIntervalDay(3650)/g' "$file" |
    "${compose[@]}" exec -T ch-server clickhouse-client --multiquery ||
    { echo "Could not apply $file" >&2; exit 1; }
done
echo 'Created the ClickHouse tables from docker/otel-collector/schema/seed'

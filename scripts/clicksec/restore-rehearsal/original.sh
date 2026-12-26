#!/usr/bin/env bash
# Make a small ClickSec with made-up data, to be backed up and restored.
# usage: original.sh FOLDER PROJECT WEB_PORT
# Uses the normal reference Compose files with local images. Needs 2 GB of memory.
set -euo pipefail
folder=$1 project=$2 port=$3
here=$(dirname "$(realpath "$0")") repo=$(realpath "$(dirname "$(realpath "$0")")/../../..")
: "${APP_IMAGE:?}" "${COLLECTOR_IMAGE:?}"
CLICKHOUSE_IMAGE=${CLICKHOUSE_IMAGE:-clickhouse/clickhouse-server:26.5-alpine}
MONGO_IMAGE=${MONGO_IMAGE:-mongo:5.0.32-focal}
RUSTFS_IMAGE=${RUSTFS_IMAGE:-rustfs/rustfs@sha256:c36b3efea3d1e503f1a2581abd0e7611e0e5820dd30e1850a52384b3fc52bda4}

umask 022
mkdir -p "$folder"
cp -r "$repo"/docker-compose.yml "$repo"/docker-compose.reference.yml "$folder"/
mkdir -p "$folder"/docker/clickhouse "$folder"/docker/otel-collector "$folder"/scripts
cp -r "$repo"/docker/clickhouse/local "$folder"/docker/clickhouse/
cp "$repo"/docker/clickhouse/test/api-user.xml "$folder"/docker/clickhouse/
cp "$repo"/docker/otel-collector/edge.config.yaml "$folder"/docker/otel-collector/
cp "$repo"/scripts/init-reference-mongo-replica-set.sh "$folder"/scripts/
# The release image runs mongosh under the name mongo. The plain image does not.
sed -i 's/^mongo=(mongo /mongo=(mongosh /' "$folder"/scripts/init-reference-mongo-replica-set.sh
# The normal cache sizes are far larger than this container.
sed -i 's/8589934592/33554432/; s/5368709120/67108864/; s#</clickhouse>#<text_log remove="1"/><error_log remove="1"/><query_metric_log remove="1"/><latency_log remove="1"/></clickhouse>#' \
  "$folder"/docker/clickhouse/local/config.xml
# ClickHouse's own diagnostic logs use more memory than all the test data.
for log in metric_log asynchronous_metric_log opentelemetry_span_log processors_profile_log \
  part_log trace_log query_thread_log query_views_log; do
  sed -i "/<$log>/,/<\/$log>/d" "$folder"/docker/clickhouse/local/config.xml
done
sed -i '0,/<default>/s//<default><max_threads>1<\/max_threads><max_insert_threads>1<\/max_insert_threads><max_block_size>8192<\/max_block_size>/' \
  "$folder"/docker/clickhouse/local/users.xml

# The gateway's own memory limit is a fixed 1500 MB, far above this container. Without a
# limit that fits, it cannot refuse logs in time and is killed with logs that it accepted.
cat > "$folder"/docker/otel-collector/small-gateway.yaml <<YAML
processors:
  memory_limiter: { limit_mib: ${GATEWAY_LIMIT_MB:-170}, spike_limit_mib: 40, check_interval: 1s }
YAML

cat > "$folder"/docker-compose.rehearsal.yml <<YAML
services:
  app:
    image: $APP_IMAGE
    pull_policy: never
    mem_limit: 520m
    ports: !override ['127.0.0.1:$port:8080']
    environment:
      FRONTEND_URL: http://localhost:$port
      EXPRESS_SESSION_SECRET: \${EXPRESS_SESSION_SECRET}
      USAGE_STATS_ENABLED: 'false'
  db: { image: '$MONGO_IMAGE', mem_limit: ${DATABASE_MEMORY:-300m}, command: [mongod, --replSet, clicksec-reference-rs, --bind_ip_all, --port, '27017', --wiredTigerCacheSizeGB, '0.25'] }
  reference-mongo-init: { image: '$MONGO_IMAGE', mem_limit: 256m }
  ch-server: { image: '$CLICKHOUSE_IMAGE', mem_limit: ${CLICKHOUSE_MEMORY:-470m}, ports: !override [], volumes: ['./docker/clickhouse/api-user.xml:/etc/clickhouse-server/users.d/api-user.xml:ro'] }
  # RustFS stalls when it starts with less memory, and a busy test machine is slow.
  rustfs: { image: '$RUSTFS_IMAGE', mem_limit: 240m, ports: !override [], healthcheck: { timeout: 10s, retries: 20 } }
  otel-collector:
    image: '$COLLECTOR_IMAGE'
    pull_policy: never
    mem_limit: ${GATEWAY_MEMORY:-250m}
    ports: !override []
    environment: { CUSTOM_OTELCOL_CONFIG_FILE: /etc/otelcol-contrib/small-gateway.yaml }
    volumes: ['./docker/otel-collector/small-gateway.yaml:/etc/otelcol-contrib/small-gateway.yaml:ro']
  otel-collector-edge: { image: '$COLLECTOR_IMAGE', pull_policy: never, mem_limit: 130m, ports: !override [] }
YAML

random() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
umask 077
cat > "$folder"/.env <<ENV
HYPERDX_API_PORT=8000
HYPERDX_APP_PORT=8080
HYPERDX_OPAMP_PORT=4320
HYPERDX_APP_URL=http://localhost
HYPERDX_API_KEY=
HYPERDX_LOG_LEVEL=info
HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default
HDX_IMAGE_REPO=unused
CH_IMAGE_REPO=unused
IMAGE_NAME_DOCKERHUB=unused
NEXT_OTEL_COLLECTOR_IMAGE_NAME_DOCKERHUB=unused
IMAGE_VERSION=unused
EXPRESS_SESSION_SECRET=$(random 32)
CLICKSEC_CLICKHOUSE_PASSWORD=$(random 32)
RUSTFS_ACCESS_KEY=rehearsal
RUSTFS_SECRET_KEY=$(random 16)
GATEWAY_OPAMP_AGENT_INSTANCE_ID=$(random 16)
EDGE_OPAMP_AGENT_INSTANCE_ID=$(random 16)
ENV
compose() {
  docker compose -p "$project" -f "$folder"/docker-compose.yml \
    -f "$folder"/docker-compose.reference.yml -f "$folder"/docker-compose.rehearsal.yml "$@"
}
setting() { sed -i "/^$1=/d" "$folder"/.env; echo "$1=$2" >> "$folder"/.env; }
value() { sed -n "s/^$1=//p" "$folder"/.env; }

compose up -d --wait db ch-server rustfs app
export URL=http://localhost:$port/api
tokens=$(node "$here"/fill.mjs accounts "$(value GATEWAY_OPAMP_AGENT_INSTANCE_ID)" "$(value EDGE_OPAMP_AGENT_INSTANCE_ID)")
read -r gateway edge key <<< "$tokens"
setting GATEWAY_OPAMP_AGENT_AUTH "$gateway"
setting EDGE_OPAMP_AGENT_AUTH "$edge"
setting EDGE_INGESTION_API_KEY "$key"
compose up -d --wait otel-collector otel-collector-edge
node "$here"/fill.mjs enrolled
# From here on the collectors use the team key. ClickSec accepts that only from
# a collector it already knows, so a lost identity could not connect again.
setting GATEWAY_OPAMP_AGENT_AUTH "$key"
setting EDGE_OPAMP_AGENT_AUTH "$key"
node "$here"/fill.mjs revoke
compose up -d --wait otel-collector otel-collector-edge
compose exec -T ch-server clickhouse-client -n < "$here"/events.sql
KEY=$key SEND="docker compose -p $project exec -T app" node "$here"/fill.mjs objects

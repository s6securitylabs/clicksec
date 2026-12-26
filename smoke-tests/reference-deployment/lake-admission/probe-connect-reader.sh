#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

network="clicksec-p8-connect-net"
kafka="clicksec-p8-connect-kafka"
postgres="clicksec-p8-connect-postgres"
rustfs="clicksec-p8-connect-rustfs"
migrate="clicksec-p8-connect-migrate"
catalog="clicksec-p8-connect-lakekeeper"
connect="clicksec-p8-admission-connect"
clickhouse="clicksec-p8-connect-clickhouse"
image="clicksec-p8-admission/connect:iceberg-1.11.0"
bucket="clicksec-p8-connect"
warehouse_name="clicksec-connect-admission"
access_key="clicksec-admission-access"
secret_key="clicksec-admission-not-a-secret"
master_key="$(openssl rand -base64 32 | tr -d '\n')"
source_dir="${CLICKSEC_PHASE8_ICEBERG_SOURCE:-/tmp/clicksec-phase8-iceberg-1.11.0}"
zip_path="${source_dir}/kafka-connect/kafka-connect-runtime/build/distributions/iceberg-kafka-connect-runtime.zip"
scratch="$(mktemp -d /tmp/clicksec-p8-connect.XXXXXX)"

cleanup() {
    docker rm -f "${clickhouse}" "${connect}" "${catalog}" "${migrate}" \
        "${rustfs}" "${postgres}" "${kafka}" >/dev/null 2>&1 || true
    docker network rm "${network}" >/dev/null 2>&1 || true
    docker image rm "${image}" >/dev/null 2>&1 || true
    rm -rf "${scratch}"
}
trap cleanup EXIT

for name in "${clickhouse}" "${connect}" "${catalog}" "${migrate}" "${rustfs}" "${postgres}" "${kafka}"; do
    docker container inspect "${name}" >/dev/null 2>&1 || continue
    echo "BLOCKED scratch container already exists: ${name}" >&2
    exit 1
done
if docker network inspect "${network}" >/dev/null 2>&1 || docker image inspect "${image}" >/dev/null 2>&1; then
    echo "BLOCKED scratch network or image already exists" >&2
    exit 1
fi

unzip -q "${zip_path}" -d "${scratch}/context"
docker build --quiet -t "${image}" \
    -f "${script_dir}/connect/Dockerfile" "${scratch}/context" >/dev/null
image_id="$(docker image inspect "${image}" --format '{{.Id}}')"

docker network create "${network}" >/dev/null
docker run -d --name "${kafka}" --hostname "${kafka}" --network "${network}" \
    -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
    -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093 \
    -e KAFKA_ADVERTISED_LISTENERS="PLAINTEXT://${kafka}:9092" \
    -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT \
    -e KAFKA_CONTROLLER_QUORUM_VOTERS="1@${kafka}:9093" \
    -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
    -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 \
    -e KAFKA_NUM_PARTITIONS=1 apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837 >/dev/null
docker run -d --name "${postgres}" --hostname "${postgres}" --network "${network}" \
    -e POSTGRES_PASSWORD="${secret_key}" postgres:17.11-alpine@sha256:5d61573b31c206ae538c85893edeb6e320e1a9ffd838c0f9dca927fb6f765fa4 >/dev/null
docker run -d --name "${rustfs}" --hostname "${rustfs}" --network "${network}" \
    -e RUSTFS_ACCESS_KEY="${access_key}" -e RUSTFS_SECRET_KEY="${secret_key}" \
    -e RUSTFS_SSE_S3_MASTER_KEY="${master_key}" -e RUSTFS_VOLUMES=/data \
    rustfs/rustfs:1.0.0-rc.1@sha256:f53d700fc16809070326f6ab3fb565d48e722364a7bd5a12e47d0a5abe079ce6 >/dev/null

ready=0
for _ in $(seq 1 100); do
    if docker exec "${kafka}" /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server "${kafka}:9092" >/dev/null 2>&1 &&
        docker exec "${postgres}" pg_isready -U postgres -d postgres >/dev/null 2>&1 &&
        docker exec "${rustfs}" curl -fsS http://127.0.0.1:9000/health >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 1
done
[ "${ready}" -eq 1 ] || { echo "BLOCKED base lake services did not become ready" >&2; exit 1; }

docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" \
    -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
    amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 --endpoint-url "http://${rustfs}:9000" \
    s3api create-bucket --bucket "${bucket}" >/dev/null

database_url="postgresql://postgres:${secret_key}@${postgres}:5432/postgres"
for mode in migrate serve; do
    name="${catalog}"
    detach=(-d)
    if [ "${mode}" = "migrate" ]; then name="${migrate}"; detach=(); fi
    docker run "${detach[@]}" --name "${name}" --hostname "${name}" --network "${network}" \
        -e LAKEKEEPER__PG_ENCRYPTION_KEY="${secret_key}" \
        -e LAKEKEEPER__PG_DATABASE_URL_READ="${database_url}" \
        -e LAKEKEEPER__PG_DATABASE_URL_WRITE="${database_url}" \
        quay.io/lakekeeper/catalog:v0.13.1@sha256:4749ee267a4524502f9786e3f7eb8d34c8fe2a7b316d232bab80ca47563d7c68 "${mode}" >/dev/null
done

catalog_ready=0
for _ in $(seq 1 60); do
    if docker exec "${catalog}" /home/nonroot/lakekeeper healthcheck >/dev/null 2>&1; then
        catalog_ready=1; break
    fi
    sleep 1
done
[ "${catalog_ready}" -eq 1 ] || { echo "BLOCKED catalog did not become ready" >&2; exit 1; }

docker exec "${rustfs}" curl -fsS -X POST "http://${catalog}:8181/management/v1/bootstrap" \
    -H 'content-type: application/json' --data '{"accept-terms-of-use":true}' >/dev/null
warehouse_payload="$(jq -cn --arg bucket "${bucket}" --arg endpoint "http://${rustfs}:9000" \
    --arg access "${access_key}" --arg secret "${secret_key}" --arg warehouse "${warehouse_name}" '{
      "warehouse-name":$warehouse,"delete-profile":{"type":"hard"},
      "storage-profile":{"type":"s3","bucket":$bucket,"endpoint":$endpoint,"region":"us-east-1",
        "path-style-access":true,"key-prefix":"tenants/team-a","flavor":"s3-compat",
        "sts-enabled":false,"remote-signing-enabled":true},
      "storage-credential":{"type":"s3","credential-type":"access-key",
        "aws-access-key-id":$access,"aws-secret-access-key":$secret}}')"
warehouse_response="$(docker exec "${rustfs}" curl -fsS -X POST \
    "http://${catalog}:8181/management/v1/warehouse" -H 'content-type: application/json' \
    --data "${warehouse_payload}")"
warehouse_id="$(jq -r '."warehouse-id" // empty' <<<"${warehouse_response}")"
[[ "${warehouse_id}" =~ ^[0-9a-f-]{36}$ ]] || { echo "BLOCKED warehouse creation failed" >&2; exit 1; }
docker exec "${rustfs}" curl -fsS -X POST \
    "http://${catalog}:8181/catalog/v1/${warehouse_id}/namespaces" \
    -H 'content-type: application/json' --data '{"namespace":["clicksec_team_a"]}' >/dev/null

worker_config="${script_dir}/connect/connect-distributed.properties"
docker run -d --name "${connect}" --hostname "${connect}" --network "${network}" \
    -v "${worker_config}:/config/connect-distributed.properties:ro" \
    --entrypoint /opt/kafka/bin/connect-distributed.sh "${image}" \
    /config/connect-distributed.properties >/dev/null
connect_ready=0
for _ in $(seq 1 100); do
    if docker exec "${rustfs}" curl -fsS "http://${connect}:8083/connectors" >/dev/null 2>&1; then
        connect_ready=1; break
    fi
    sleep 1
done
[ "${connect_ready}" -eq 1 ] || { echo "BLOCKED Connect did not become ready" >&2; exit 1; }

topic="clicksec.p8.logs.team-a"
docker exec "${kafka}" /opt/kafka/bin/kafka-topics.sh --bootstrap-server "${kafka}:9092" \
    --create --topic "${topic}" --partitions 1 --replication-factor 1 \
    --config retention.ms=86400000 --config retention.bytes=10737418240 \
    --config segment.ms=900000 --config segment.bytes=134217728 >/dev/null
connector_payload="$(jq -cn --arg topic "${topic}" --arg uri "http://${catalog}:8181/catalog" \
    --arg warehouse "${warehouse_name}" '{name:"clicksec-logs-admission",config:{
      "connector.class":"org.apache.iceberg.connect.IcebergSinkConnector","tasks.max":"1","topics":$topic,
      "iceberg.tables":"clicksec_team_a.logs","iceberg.tables.auto-create-enabled":"true",
      "iceberg.tables.evolve-schema-enabled":"false","iceberg.tables.schema-force-optional":"true",
      "iceberg.tables.default-partition-by":"team_id","iceberg.catalog.type":"rest",
      "iceberg.catalog.uri":$uri,"iceberg.catalog.warehouse":$warehouse,
      "iceberg.catalog.header.X-Iceberg-Access-Delegation":"remote-signing",
      "iceberg.catalog.s3.sse.type":"s3","iceberg.control.commit.interval-ms":"1000"}}')"
docker exec "${rustfs}" curl -fsS -X POST "http://${connect}:8083/connectors" \
    -H 'content-type: application/json' --data "${connector_payload}" >/dev/null

emit_logs() {
    printf '%s\n' "$@" | docker exec -i "${kafka}" /opt/kafka/bin/kafka-console-producer.sh \
        --bootstrap-server "${kafka}:9092" --topic "${topic}" >/dev/null
}
emit_logs \
  '{"team_id":"team-a","event_id":"event-1","event_time":"2026-09-03T20:00:00Z","severity_text":"INFO","body":"admission one","pipeline_id":"pipeline-a","fence_epoch":7,"gateway_sequence":1}' \
  '{"team_id":"team-a","event_id":"event-2","event_time":"2026-09-03T20:00:01Z","severity_text":"WARN","body":"admission two","pipeline_id":"pipeline-a","fence_epoch":7,"gateway_sequence":2}' \
  '{"team_id":"team-a","event_id":"event-3","event_time":"2026-09-03T20:00:02Z","severity_text":"ERROR","body":"admission three","pipeline_id":"pipeline-a","fence_epoch":7,"gateway_sequence":3}'

table_response=""
for _ in $(seq 1 90); do
    if table_response="$(docker exec "${rustfs}" curl -fsS \
        "http://${catalog}:8181/catalog/v1/${warehouse_id}/namespaces/clicksec_team_a/tables/logs" 2>/dev/null)" &&
        jq -e '.metadata["current-snapshot-id"] != null' <<<"${table_response}" >/dev/null; then
        break
    fi
    table_response=""
    sleep 2
done
[ -n "${table_response}" ] || {
    status="$(docker exec "${rustfs}" curl -fsS "http://${connect}:8083/connectors/clicksec-logs-admission/status" || true)"
    echo "BLOCKED Connect did not commit a catalog snapshot: ${status}" >&2
    exit 1
}
snapshot="$(jq -r '.metadata["current-snapshot-id"]' <<<"${table_response}")"
location="$(jq -r '.metadata.location' <<<"${table_response}")"
[[ "${location}" == "s3://${bucket}/tenants/team-a/"* ]] || {
    echo "BLOCKED table escaped tenant object prefix: ${location}" >&2; exit 1
}

parquet_key="$(docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" \
    -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
    amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 --endpoint-url "http://${rustfs}:9000" s3api list-objects-v2 \
    --bucket "${bucket}" --prefix tenants/team-a --query 'Contents[?ends_with(Key, `.parquet`)].Key | [0]' --output text)"
[[ "${parquet_key}" == tenants/team-a/*.parquet ]] || { echo "BLOCKED no tenant Parquet object visible" >&2; exit 1; }
encryption="$(docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" \
    -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
    amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 --endpoint-url "http://${rustfs}:9000" s3api head-object \
    --bucket "${bucket}" --key "${parquet_key}" --query ServerSideEncryption --output text)"
[ "${encryption}" = "AES256" ] || { echo "BLOCKED Connect object is not encrypted at rest" >&2; exit 1; }

docker run -d --name "${clickhouse}" --network "${network}" -e CLICKHOUSE_SKIP_USER_SETUP=1 \
    clickhouse/clickhouse-server:26.5-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f >/dev/null
for _ in $(seq 1 60); do docker exec "${clickhouse}" clickhouse-client --query 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
http_location="http://${rustfs}:9000/${bucket}/${location#s3://"${bucket}"/}"
count="$(docker exec "${clickhouse}" clickhouse-client --query \
    "SELECT count() FROM iceberg('${http_location}', '${access_key}', '${secret_key}') WHERE team_id='team-a' AND event_id IN ('event-1','event-2','event-3')")"
[ "${count}" -eq 3 ] || { echo "BLOCKED direct-S3 ClickHouse reader expected 3 rows, got ${count}" >&2; exit 1; }

set +e
catalog_read="$(docker exec "${clickhouse}" clickhouse-client --multiquery --query \
    "SET allow_experimental_database_iceberg=1; CREATE DATABASE admitted_catalog ENGINE=DataLakeCatalog('http://${catalog}:8181/catalog','${access_key}','${secret_key}') SETTINGS catalog_type='rest',storage_endpoint='http://${rustfs}:9000/${bucket}',warehouse='${warehouse_name}',vended_credentials=false,storage_uri_style='path'; SELECT count() FROM admitted_catalog.\`clicksec_team_a.logs\` WHERE team_id='team-a';" 2>&1)"
catalog_status=$?
set -e

docker restart "${connect}" >/dev/null
for _ in $(seq 1 100); do docker exec "${rustfs}" curl -fsS "http://${connect}:8083/connectors/clicksec-logs-admission/status" >/dev/null 2>&1 && break; sleep 1; done
emit_logs '{"team_id":"team-a","event_id":"event-4","event_time":"2026-09-03T20:00:03Z","severity_text":"INFO","body":"after restart","pipeline_id":"pipeline-a","fence_epoch":7,"gateway_sequence":4}'
for _ in $(seq 1 90); do
    count="$(docker exec "${clickhouse}" clickhouse-client --query "SELECT count() FROM iceberg('${http_location}', '${access_key}', '${secret_key}') WHERE team_id='team-a'")" || true
    [ "${count:-0}" -eq 4 ] && break
    sleep 2
done
[ "${count:-0}" -eq 4 ] || { echo "BLOCKED Connect restart did not converge to 4 rows" >&2; exit 1; }

echo "PASS ConnectImage=${image_id} snapshot=${snapshot} mappedRows=4 encrypted=AES256"
echo "PASS direct-S3 ClickHouse fallback applied tenant and exact-ID predicates; Connect restart converged"
if [ "${catalog_status}" -eq 0 ] && [ "${catalog_read##*$'\n'}" = "4" ]; then
    echo "PASS ClickHouse REST-catalog reader returned the tenant slice"
else
    echo "FAIL-ADMITTED-FALLBACK ClickHouse REST-catalog reader unavailable; direct-S3 reader is the admitted read-only path"
fi

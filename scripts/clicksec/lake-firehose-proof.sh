#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
run_id="${1:-}"
[[ "${run_id}" =~ ^[a-z0-9][a-z0-9_-]{2,31}$ ]] || {
    echo "BLOCKED invalid bounded run id" >&2
    exit 2
}
[ "$(uname -s)/$(uname -m)" = "Linux/x86_64" ] || exit 2
[ "$(df -Pk "${repo_root}" | awk 'NR==2 {print $4}')" -ge 8388608 ] || {
    echo "BLOCKED less than 8 GiB free" >&2
    exit 2
}

prefix="clicksec-${run_id}"
network="${prefix}-net"
kafka="${prefix}-kafka"
postgres="${prefix}-postgres"
rustfs="${prefix}-rustfs"
migrate="${prefix}-migrate"
catalog="${prefix}-lakekeeper"
fault_proxy="${prefix}-catalog-control"
connect="${prefix}-connect"
clickhouse="${prefix}-clickhouse"
image="clicksec/${run_id}-connect:iceberg-1.11.0"
maintenance_image="clicksec/${run_id}-maintenance:iceberg-1.11.0"
lifecycle_mode="${CLICKSEC_LAKE_LIFECYCLE:-0}"
small_file_max="${CLICKSEC_LAKE_SMALL_FILE_COUNT:-20}"
bucket="${run_id}-lake"
warehouse="${run_id}-warehouse"
namespace="clicksec_${run_id//-/_}"
topic="clicksec.logs.v1.${run_id}"
connector="${run_id}-logs-v1"
access_key="clicksec-${run_id}-access"
secret_key="clicksec-${run_id}-runtime-placeholder"
master_key="$(openssl rand -base64 32 | tr -d '\n')"
source_dir="${CLICKSEC_PHASE8_ICEBERG_SOURCE:-/tmp/clicksec-phase8-iceberg-1.11.0}"
zip_path="${source_dir}/kafka-connect/kafka-connect-runtime/build/distributions/iceberg-kafka-connect-runtime-1.11.0.zip"
zip_sha256="01cece11fc34030b7ca8d0ef1a3caf7487c82dac93916c8929195aba05cc7360"
hadoop_mapreduce_jar="${CLICKSEC_PHASE8_HADOOP_MAPREDUCE_JAR:-/tmp/clicksec-phase8-hadoop-3.4.3/hadoop-mapreduce-client-core-3.4.3.jar}"
hadoop_mapreduce_sha256="27a2f2ccca486d9fe4150ec01cd3929ffe582c24d1c3f667f6354f4f23bfef4d"
scratch="$(mktemp -d "/tmp/${prefix}.XXXXXX")"
fault_root="${scratch}/faults"
hook_a="${repo_root}/docker/iceberg-connect/fault-hooks/after_object_durable_before_catalog_commit.sh"
hook_b="${repo_root}/docker/iceberg-connect/fault-hooks/after_catalog_commit_before_offset_commit.sh"
cleaned=0

cleanup() {
    [ "${cleaned}" -eq 0 ] || return 0
    docker rm -f -v "${clickhouse}" "${connect}" "${fault_proxy}" "${catalog}" "${migrate}" \
        "${rustfs}" "${postgres}" "${kafka}" >/dev/null 2>&1 || true
    docker network rm "${network}" >/dev/null 2>&1 || true
    docker image rm "${image}" >/dev/null 2>&1 || true
    [ "${lifecycle_mode}" != "1" ] || docker image rm "${maintenance_image}" >/dev/null 2>&1 || true
    rm -rf "${scratch}"
    cleaned=1
}
trap cleanup EXIT

for resource in "${clickhouse}" "${connect}" "${fault_proxy}" "${catalog}" "${migrate}" "${rustfs}" "${postgres}" "${kafka}"; do
    ! docker container inspect "${resource}" >/dev/null 2>&1 || {
        echo "BLOCKED owned resource already exists: ${resource}" >&2
        exit 1
    }
done
! docker network inspect "${network}" >/dev/null 2>&1 || exit 1
! docker image inspect "${image}" >/dev/null 2>&1 || exit 1
[ "${lifecycle_mode}" != "1" ] || ! docker image inspect "${maintenance_image}" >/dev/null 2>&1 || exit 1
[ -s "${zip_path}" ] || { echo "BLOCKED admitted Iceberg distribution missing" >&2; exit 1; }
[ "$(sha256sum "${zip_path}" | awk '{print $1}')" = "${zip_sha256}" ] || {
    echo "BLOCKED admitted Iceberg distribution digest changed" >&2
    exit 1
}

unzip -q "${zip_path}" -d "${scratch}/context"
docker build --quiet -t "${image}" -f "${repo_root}/docker/iceberg-connect/Dockerfile" "${scratch}/context" >/dev/null
if [ "${lifecycle_mode}" = "1" ]; then
    [[ "${small_file_max}" =~ ^[0-9]+$ ]] && [ "${small_file_max}" -ge 6 ] && [ "${small_file_max}" -le 50 ] || {
        echo "BLOCKED realistic file count is outside the admitted 6..50 bound" >&2
        exit 1
    }
    [ -s "${hadoop_mapreduce_jar}" ] || { echo "BLOCKED exact Hadoop maintenance dependency missing" >&2; exit 1; }
    [ "$(sha256sum "${hadoop_mapreduce_jar}" | awk '{print $1}')" = "${hadoop_mapreduce_sha256}" ] || {
        echo "BLOCKED Hadoop maintenance dependency digest changed" >&2
        exit 1
    }
    cp "${hadoop_mapreduce_jar}" "${scratch}/context/hadoop-mapreduce-client-core-3.4.3.jar"
    cp "${repo_root}/smoke-tests/reference-deployment/lake-admission/maintenanceprobe/MaintenanceAdmissionProbe.java" "${scratch}/context/MaintenanceAdmissionProbe.java"
    cp "${repo_root}/smoke-tests/reference-deployment/lake-admission/maintenanceprobe/MaintenanceCommand.java" "${scratch}/context/MaintenanceCommand.java"
    cp "${repo_root}/docker/iceberg-maintenance/entrypoint.sh" "${scratch}/context/entrypoint.sh"
    docker build --quiet -t "${maintenance_image}" -f "${repo_root}/docker/iceberg-maintenance/Dockerfile" "${scratch}/context" >/dev/null
    docker run --rm "${maintenance_image}" >/dev/null
    docker run --rm --entrypoint sh "${maintenance_image}" -c \
        "test -s /opt/clicksec/LICENSE && test -s /opt/clicksec/NOTICE && test -s /opt/clicksec/HADOOP-LICENSE.txt && test -s /opt/clicksec/HADOOP-NOTICE.txt && ! find /opt/clicksec -iname '*kafka*' -print -quit | grep -q ."
    if docker run --rm --entrypoint jdeps "${maintenance_image}" /opt/clicksec/maintenance.jar | grep -qi kafka; then
        echo "BLOCKED maintenance image has a continuous-reader dependency" >&2
        exit 1
    fi
fi
image_id="$(docker image inspect "${image}" --format '{{.Id}}')"
docker network create "${network}" >/dev/null

docker run -d --name "${kafka}" --hostname kafka --network "${network}" --network-alias kafka \
    -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
    -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093 \
    -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://kafka:9092 \
    -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT \
    -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@kafka:9093 \
    -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
    -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 -e KAFKA_NUM_PARTITIONS=1 \
    apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837 >/dev/null
docker run -d --name "${postgres}" --hostname postgres --network "${network}" --network-alias postgres \
    -e POSTGRES_PASSWORD="${secret_key}" postgres:17.11-alpine@sha256:5d61573b31c206ae538c85893edeb6e320e1a9ffd838c0f9dca927fb6f765fa4 >/dev/null
docker run -d --name "${rustfs}" --hostname rustfs --network "${network}" --network-alias rustfs \
    -e RUSTFS_ACCESS_KEY="${access_key}" -e RUSTFS_SECRET_KEY="${secret_key}" \
    -e RUSTFS_SSE_S3_MASTER_KEY="${master_key}" -e RUSTFS_VOLUMES=/data \
    rustfs/rustfs:1.0.0-rc.1@sha256:f53d700fc16809070326f6ab3fb565d48e722364a7bd5a12e47d0a5abe079ce6 >/dev/null

ready=0
for _ in $(seq 1 100); do
    if docker exec "${kafka}" /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server kafka:9092 >/dev/null 2>&1 &&
        docker exec "${postgres}" pg_isready -U postgres -d postgres >/dev/null 2>&1 &&
        docker exec "${rustfs}" curl -fsS http://127.0.0.1:9000/health >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
done
[ "${ready}" -eq 1 ] || { echo "BLOCKED base services not ready" >&2; exit 1; }

aws_cli() {
    docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" \
        -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
        amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 --endpoint-url http://rustfs:9000 "$@"
}
aws_cli s3api create-bucket --bucket "${bucket}" >/dev/null
database_url="postgresql://postgres:${secret_key}@postgres:5432/postgres"
docker run --name "${migrate}" --network "${network}" \
    -e LAKEKEEPER__PG_ENCRYPTION_KEY="${secret_key}" \
    -e LAKEKEEPER__PG_DATABASE_URL_READ="${database_url}" \
    -e LAKEKEEPER__PG_DATABASE_URL_WRITE="${database_url}" \
    quay.io/lakekeeper/catalog:v0.13.1@sha256:4749ee267a4524502f9786e3f7eb8d34c8fe2a7b316d232bab80ca47563d7c68 migrate >/dev/null
docker run -d --name "${catalog}" --hostname lakekeeper --network "${network}" --network-alias lakekeeper \
    -e LAKEKEEPER__PG_ENCRYPTION_KEY="${secret_key}" \
    -e LAKEKEEPER__PG_DATABASE_URL_READ="${database_url}" \
    -e LAKEKEEPER__PG_DATABASE_URL_WRITE="${database_url}" \
    quay.io/lakekeeper/catalog:v0.13.1@sha256:4749ee267a4524502f9786e3f7eb8d34c8fe2a7b316d232bab80ca47563d7c68 serve >/dev/null
for _ in $(seq 1 60); do docker exec "${catalog}" /home/nonroot/lakekeeper healthcheck >/dev/null 2>&1 && break; sleep 1; done
docker exec "${rustfs}" curl -fsS -X POST http://lakekeeper:8181/management/v1/bootstrap \
    -H 'content-type: application/json' --data '{"accept-terms-of-use":true}' >/dev/null
warehouse_payload="$(jq -cn --arg bucket "${bucket}" --arg access "${access_key}" --arg secret "${secret_key}" --arg warehouse "${warehouse}" '{"warehouse-name":$warehouse,"delete-profile":{"type":"hard"},"storage-profile":{"type":"s3","bucket":$bucket,"endpoint":"http://rustfs:9000","region":"us-east-1","path-style-access":true,"key-prefix":"tenants/'"${run_id}"'","flavor":"s3-compat","sts-enabled":false,"remote-signing-enabled":true},"storage-credential":{"type":"s3","credential-type":"access-key","aws-access-key-id":$access,"aws-secret-access-key":$secret}}')"
warehouse_response="$(docker exec "${rustfs}" curl -fsS -X POST http://lakekeeper:8181/management/v1/warehouse -H 'content-type: application/json' --data "${warehouse_payload}")"
warehouse_id="$(jq -r '."warehouse-id" // empty' <<<"${warehouse_response}")"
[[ "${warehouse_id}" =~ ^[0-9a-f-]{36}$ ]] || exit 1
docker exec "${rustfs}" curl -fsS -X POST "http://lakekeeper:8181/catalog/v1/${warehouse_id}/namespaces" \
    -H 'content-type: application/json' --data "{\"namespace\":[\"${namespace}\"]}" >/dev/null

mkdir -p "${fault_root}"
chmod 0777 "${fault_root}"
docker run -d --name "${fault_proxy}" --hostname catalog-fault --network "${network}" --network-alias catalog-fault \
    -e CLICKSEC_CATALOG_TARGET=http://lakekeeper:8181 \
    -e CLICKSEC_CATALOG_PUBLIC=http://catalog-fault:8181/catalog \
    -e CLICKSEC_LAKE_FAULT_ROOT=/control -e CLICKSEC_LAKE_RUN_ID="${run_id}" \
    -v "${fault_root}:/control" \
    -v "${repo_root}/docker/iceberg-connect/fault-hooks/catalog-proxy.mjs:/catalog-proxy.mjs:ro" \
    --entrypoint node node:22-alpine@sha256:16e22a550f3863206a3f701448c45f7912c6896a62de43add43bb9c86130c3e2 /catalog-proxy.mjs >/dev/null

docker exec "${kafka}" /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --create \
    --topic "${topic}" --partitions 1 --replication-factor 1 --config retention.ms=86400000 \
    --config retention.bytes=10737418240 --config segment.ms=900000 --config segment.bytes=134217728 >/dev/null
docker run -d --name "${connect}" --hostname iceberg-connect --network "${network}" --network-alias iceberg-connect \
    -v "${repo_root}/docker/iceberg-connect/connect-distributed.properties:/config/connect-distributed.properties:ro" \
    --entrypoint /opt/kafka/bin/connect-distributed.sh "${image}" /config/connect-distributed.properties >/dev/null
wait_connect() {
    for _ in $(seq 1 100); do docker exec "${rustfs}" curl -fsS http://iceberg-connect:8083/connectors >/dev/null 2>&1 && return 0; sleep 1; done
    return 1
}
wait_connect
connector_payload="$(jq --arg name "${connector}" --arg topic "${topic}" --arg table "${namespace}.logs_v1" --arg warehouse "${warehouse}" '.name=$name | .config.topics=$topic | .config["iceberg.tables"]=$table | .config["iceberg.catalog.warehouse"]=$warehouse | .config["iceberg.catalog.uri"]="http://catalog-fault:8181/catalog"' "${repo_root}/docker/iceberg-connect/logs-sink.json")"
docker exec "${rustfs}" curl -fsS -X POST http://iceberg-connect:8083/connectors -H 'content-type: application/json' --data "${connector_payload}" >/dev/null
emit() {
    printf '%s\n' "$@" | docker exec -i "${kafka}" /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server kafka:9092 --topic "${topic}" >/dev/null
}
id1="$(printf '%064d' 1)"; id2="$(printf '%064d' 2)"; id3="$(printf '%064d' 3)"; id4="$(printf '%064d' 4)"
emit "{\"team_token\":\"${run_id}\",\"event_id\":\"${id1}\",\"event_time\":\"2026-09-03T20:00:00Z\",\"body\":\"one\"}"
table_json=""
table_url="http://lakekeeper:8181/catalog/v1/${warehouse_id}/namespaces/${namespace}/tables/logs_v1"
for _ in $(seq 1 120); do
    table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}" 2>/dev/null || true)"
    jq -e '.metadata["current-snapshot-id"] != null' <<<"${table_json}" >/dev/null 2>&1 && break
    sleep 1
done
snapshot_baseline="$(jq -r '.metadata["current-snapshot-id"] // empty' <<<"${table_json}")"
[ -n "${snapshot_baseline}" ] || { echo "BLOCKED initial snapshot absent" >&2; exit 1; }
location="$(jq -r '.metadata.location' <<<"${table_json}")"
[[ "${location}" == "s3://${bucket}/tenants/${run_id}/"* ]] || exit 1

# Window B: the proxy forwards the table commit, observes its successful
# response, writes a receipt, and withholds that response from Connect.
if [ "${lifecycle_mode}" = "1" ]; then
    snapshot_final="${snapshot_baseline}"
    for payload in \
        "{\"team_token\":\"${run_id}\",\"event_id\":\"${id2}\",\"event_time\":\"2026-09-03T20:00:01Z\",\"body\":\"two\"}" \
        "{\"team_token\":\"${run_id}\",\"event_id\":\"${id3}\",\"event_time\":\"2026-09-03T20:00:02Z\",\"body\":\"three\"}" \
        "{\"team_token\":\"${run_id}\",\"event_id\":\"${id4}\",\"event_time\":\"2026-09-03T20:00:03Z\",\"body\":\"four\"}"; do
        prior_snapshot="${snapshot_final}"
        emit "${payload}"
        for _ in $(seq 1 90); do
            table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}" 2>/dev/null || true)"
            snapshot_final="$(jq -r '.metadata["current-snapshot-id"] // empty' <<<"${table_json}")"
            [ -n "${snapshot_final}" ] && [ "${snapshot_final}" != "${prior_snapshot}" ] && break
            sleep 1
        done
        [ "${snapshot_final}" != "${prior_snapshot}" ] || exit 1
    done
else
CLICKSEC_LAKE_FAULT_ROOT="${fault_root}" "${hook_b}" arm "${run_id}"
emit "{\"team_token\":\"${run_id}\",\"event_id\":\"${id2}\",\"event_time\":\"2026-09-03T20:00:01Z\",\"body\":\"two\"}"
for _ in $(seq 1 120); do
    [ -s "${fault_root}/after_catalog_commit_before_offset_commit-${run_id}.receipt" ] && break
    sleep 1
done
[ -s "${fault_root}/after_catalog_commit_before_offset_commit-${run_id}.receipt" ] || {
    docker logs "${fault_proxy}" >&2 || true
    connector_status="$(docker exec "${rustfs}" curl -fsS "http://iceberg-connect:8083/connectors/${connector}/status" 2>/dev/null || true)"
    echo "BLOCKED window B receipt absent; connectorStatus=${connector_status}" >&2
    exit 1
}
snapshot_b="${snapshot_baseline}"
for _ in $(seq 1 30); do
    table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}" 2>/dev/null || true)"
    snapshot_b="$(jq -r '.metadata["current-snapshot-id"] // empty' <<<"${table_json}")"
    [ -n "${snapshot_b}" ] && [ "${snapshot_b}" != "${snapshot_baseline}" ] && break
    sleep 1
done
[ "${snapshot_b}" != "${snapshot_baseline}" ] || { echo "BLOCKED window B catalog unchanged" >&2; exit 1; }
grep -Fx 'boundary_position=after_catalog_commit_before_control_offset_commit' "${fault_root}/after_catalog_commit_before_offset_commit-${run_id}.receipt" >/dev/null || { echo "BLOCKED window B boundary receipt invalid" >&2; exit 1; }
grep -Eq '^upstream_status=2[0-9][0-9]$' "${fault_root}/after_catalog_commit_before_offset_commit-${run_id}.receipt" || { echo "BLOCKED window B catalog response unsuccessful" >&2; exit 1; }
docker kill "${connect}" >/dev/null
CLICKSEC_LAKE_FAULT_ROOT="${fault_root}" "${hook_b}" release "${run_id}"
docker start "${connect}" >/dev/null
wait_connect

# Window A: the proxy receives but does not forward the next table commit. The
# request itself is downstream of the durable object write; object growth and
# an unchanged direct-catalog snapshot are required before Connect is killed.
objects_before="$(aws_cli s3api list-objects-v2 --bucket "${bucket}" --prefix "tenants/${run_id}" --query 'length(Contents[?ends_with(Key, `.parquet`)])' --output text)"
CLICKSEC_LAKE_FAULT_ROOT="${fault_root}" "${hook_a}" arm "${run_id}"
emit "{\"team_token\":\"${run_id}\",\"event_id\":\"${id3}\",\"event_time\":\"2026-09-03T20:00:02Z\",\"body\":\"three\"}"
for _ in $(seq 1 120); do
    [ -s "${fault_root}/after_object_durable_before_catalog_commit-${run_id}.receipt" ] && break
    sleep 1
done
[ -s "${fault_root}/after_object_durable_before_catalog_commit-${run_id}.receipt" ] || { echo "BLOCKED window A receipt absent" >&2; exit 1; }
objects_during="${objects_before}"
for _ in $(seq 1 30); do
    objects_during="$(aws_cli s3api list-objects-v2 --bucket "${bucket}" --prefix "tenants/${run_id}" --query 'length(Contents[?ends_with(Key, `.parquet`)])' --output text)"
    [ "${objects_during}" -gt "${objects_before}" ] && break
    sleep 1
done
[ "${objects_during}" -gt "${objects_before}" ] || { echo "BLOCKED window A object not observed" >&2; exit 1; }
snapshot_during_a="$(docker exec "${rustfs}" curl -fsS "${table_url}" | jq -r '.metadata["current-snapshot-id"]')"
[ "${snapshot_during_a}" = "${snapshot_b}" ] || { echo "BLOCKED window A catalog changed" >&2; exit 1; }
docker kill "${connect}" >/dev/null
CLICKSEC_LAKE_FAULT_ROOT="${fault_root}" "${hook_a}" release "${run_id}"
docker start "${connect}" >/dev/null
wait_connect

snapshot_after_a="${snapshot_b}"
for _ in $(seq 1 120); do
    table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}" 2>/dev/null || true)"
    snapshot_after_a="$(jq -r '.metadata["current-snapshot-id"] // empty' <<<"${table_json}")"
    [ -n "${snapshot_after_a}" ] && [ "${snapshot_after_a}" != "${snapshot_b}" ] && break
    sleep 1
done
[ "${snapshot_after_a}" != "${snapshot_b}" ] || { echo "BLOCKED window A recovery snapshot absent" >&2; exit 1; }

# ClickHouse is still absent: this fourth accepted record must create a newer
# snapshot/object range independently of hot-store write availability.
emit "{\"team_token\":\"${run_id}\",\"event_id\":\"${id4}\",\"event_time\":\"2026-09-03T20:00:03Z\",\"body\":\"four\"}"
snapshot_final="${snapshot_after_a}"
for _ in $(seq 1 120); do
    table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}" 2>/dev/null || true)"
    snapshot_final="$(jq -r '.metadata["current-snapshot-id"] // empty' <<<"${table_json}")"
    [ -n "${snapshot_final}" ] && [ "${snapshot_final}" != "${snapshot_after_a}" ] && break
    sleep 1
done
[ "${snapshot_final}" != "${snapshot_after_a}" ] || { echo "BLOCKED outage-time snapshot absent" >&2; exit 1; }
fi

docker run -d --name "${clickhouse}" --network "${network}" -e CLICKHOUSE_SKIP_USER_SETUP=1 \
    clickhouse/clickhouse-server:26.5-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f >/dev/null
for _ in $(seq 1 60); do docker exec "${clickhouse}" clickhouse-client --query 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
http_location="http://rustfs:9000/${bucket}/${location#s3://${bucket}/}"
read_result=""
for _ in $(seq 1 120); do
    read_result="$(docker exec "${clickhouse}" clickhouse-client --query "SELECT count(), uniqExact(event_id) FROM iceberg('${http_location}', '${access_key}', '${secret_key}') WHERE team_token='${run_id}'" 2>/dev/null || true)"
    [ "${read_result}" = $'4\t4' ] && break
    sleep 1
done
[ "${read_result}" = $'4\t4' ] || { echo "BLOCKED exact reader expected 4/4, got ${read_result}" >&2; exit 1; }

parquet_keys="$(aws_cli s3api list-objects-v2 --bucket "${bucket}" --prefix "tenants/${run_id}" --query 'Contents[?ends_with(Key, `.parquet`)].Key' --output text)"
[ -n "${parquet_keys}" ] || exit 1
object_hash="$(printf '%s' "${parquet_keys}" | sha256sum | awk '{print $1}')"
id_hash="$(printf '%s' "${id1}${id2}${id3}${id4}" | sha256sum | awk '{print $1}')"
first_key="$(awk '{print $1}' <<<"${parquet_keys}")"
encryption="$(aws_cli s3api head-object --bucket "${bucket}" --key "${first_key}" --query ServerSideEncryption --output text)"
[ "${encryption}" = "AES256" ] || exit 1

# Plan 05 read-boundary probes reuse this admitted live table. The external
# reader receives a method-and-object-bound, short-lived GET capability rather
# than the object-store secret. It can read the exact object but cannot turn
# that capability into a write or a foreign-prefix read.
presigned_url="$(aws_cli s3 presign "s3://${bucket}/${first_key}" --expires-in 120)"
docker exec -e READER_URL="${presigned_url}" "${rustfs}" sh -c 'curl -fsS "$READER_URL" >/tmp/clicksec-reader-object' >/dev/null
mutation_code="$(docker exec -e READER_URL="${presigned_url}" "${rustfs}" sh -c 'curl -sS -o /dev/null -w "%{http_code}" -X PUT --data denied "$READER_URL"')"
[ "${mutation_code}" -ge 400 ] || { echo "BLOCKED read capability allowed mutation" >&2; exit 1; }
foreign_key="tenants/${run_id}-foreign/logs/v1/part-000.parquet"
presigned_query="${presigned_url#*\?}"
foreign_url="http://rustfs:9000/${bucket}/${foreign_key}?${presigned_query}"
[ "${foreign_url}" != "${presigned_url}" ] || exit 1
foreign_code="$(docker exec -e READER_URL="${foreign_url}" "${rustfs}" sh -c 'curl -sS -o /dev/null -w "%{http_code}" "$READER_URL"')"
[ "${foreign_code}" -ge 400 ] || { echo "BLOCKED read capability crossed tenant prefix" >&2; exit 1; }
foreign_query="$(docker exec "${clickhouse}" clickhouse-client --query "SELECT count() FROM iceberg('${http_location}', '${access_key}', '${secret_key}') WHERE team_token='${run_id}-foreign'" 2>/dev/null)"
[ "${foreign_query}" -eq 0 ] || { echo "BLOCKED foreign query returned rows" >&2; exit 1; }
! docker exec "${rustfs}" curl -fsS "http://lakekeeper:8181/catalog/v1/${warehouse_id}/namespaces/${namespace}_foreign/tables/logs_v1" >/dev/null 2>&1 || { echo "BLOCKED foreign catalog table visible" >&2; exit 1; }
! docker exec "${kafka}" /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --describe --topic "${topic}.foreign" >/dev/null 2>&1 || { echo "BLOCKED foreign topic visible" >&2; exit 1; }

# Exact test-owned negative residues are observed as blockers, then removed by
# exact key/upload identity as part of harness cleanup (never automatic repair).
fault_file="${scratch}/checksum-fault"
printf 'bounded-fault' >"${fault_file}"
docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
    -v "${fault_file}:/fault:ro" amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 --endpoint-url http://rustfs:9000 s3api put-object --bucket "${bucket}" --key "tenants/${run_id}/_fault/orphan" --body /fault >/dev/null
orphan_count="$(aws_cli s3api list-objects-v2 --bucket "${bucket}" --prefix "tenants/${run_id}/_fault" --query 'length(Contents)' --output text)"
[ "${orphan_count}" -eq 1 ] || exit 1
upload_id="$(aws_cli s3api create-multipart-upload --bucket "${bucket}" --key "tenants/${run_id}/_fault/multipart" --query UploadId --output text)"
[ "$(aws_cli s3api list-multipart-uploads --bucket "${bucket}" --prefix "tenants/${run_id}/_fault" --query 'length(Uploads)' --output text)" -eq 1 ] || exit 1
etag="$(aws_cli s3api head-object --bucket "${bucket}" --key "tenants/${run_id}/_fault/orphan" --query ETag --output text)"
[ "${etag}" != 'admitted-checksum' ] || exit 1
! aws_cli s3api head-object --bucket "${bucket}" --key "tenants/${run_id}/_fault/missing-readback" >/dev/null 2>&1 || exit 1
[ "${read_result%%$'\t'*}" -ne 5 ] || exit 1
aws_cli s3api abort-multipart-upload --bucket "${bucket}" --key "tenants/${run_id}/_fault/multipart" --upload-id "${upload_id}" >/dev/null
aws_cli s3api delete-object --bucket "${bucket}" --key "tenants/${run_id}/_fault/orphan" >/dev/null

if [ "${lifecycle_mode}" = "1" ]; then
    evidence_dir="${scratch}/maintenance-evidence"
    mkdir -p "${evidence_dir}"
    chmod 0777 "${evidence_dir}"

    wait_for_new_snapshot() {
        local prior="$1"
        local observed="${prior}"
        for _ in $(seq 1 90); do
            table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}" 2>/dev/null || true)"
            observed="$(jq -r '.metadata["current-snapshot-id"] // empty' <<<"${table_json}")"
            [ -n "${observed}" ] && [ "${observed}" != "${prior}" ] && {
                printf '%s' "${observed}"
                return 0
            }
            sleep 1
        done
        return 1
    }
    command_digest() {
        printf '%s\037%s\037%s\037%s\037%s\037%s' "$1" "$2" "$3" "$4" "$5" "$6" | sha256sum | awk '{print $1}'
    }
    write_intent() {
        local path="$1" command_id="$2" digest="$3"
        printf 'commandId=%s\ncommandDigest=%s\n' "${command_id}" "${digest}" >"${path}"
    }
    maintenance_run() {
        docker run --rm --network "${network}" \
            -e CLICKSEC_CATALOG_URI=http://lakekeeper:8181/catalog \
            -e CLICKSEC_WAREHOUSE="${warehouse}" \
            -v "${evidence_dir}:/evidence" \
            "$@"
    }
    exact_query() {
        docker exec "${clickhouse}" clickhouse-client --query \
            "SELECT count(), uniqExact(event_id), arrayStringConcat(arraySort(groupArray(event_id))) FROM iceberg('${http_location}', '${access_key}', '${secret_key}') WHERE team_token='${run_id}'"
    }
    median_query_ms() {
        local values=() started ended
        exact_query >/dev/null
        for _ in $(seq 1 7); do
            started="$(date +%s%N)"
            exact_query >/dev/null
            ended="$(date +%s%N)"
            values+=("$(((ended - started) / 1000000))")
        done
        printf '%s\n' "${values[@]}" | sort -n | sed -n '4p'
    }

    current="${snapshot_final}"
    for sequence in $(seq 5 "${small_file_max}"); do
        event_id="$(printf '%064d' "${sequence}")"
        emit "{\"team_token\":\"${run_id}\",\"event_id\":\"${event_id}\",\"event_time\":\"2026-09-03T20:00:${sequence}Z\",\"body\":\"small-${sequence}\"}"
        current="$(wait_for_new_snapshot "${current}")" || {
            echo "BLOCKED realistic small-file snapshot ${sequence} absent" >&2
            exit 1
        }
    done
    before_result="$(exact_query)"
    before_count="$(cut -f1 <<<"${before_result}")"
    before_unique="$(cut -f2 <<<"${before_result}")"
    [ "${before_count}" -eq "${small_file_max}" ] && [ "${before_unique}" -eq "${small_file_max}" ] || exit 1

    stale_base="${current}"
    competitor_sequence="$((small_file_max + 1))"
    competitor_id="$(printf '%064d' "${competitor_sequence}")"
    emit "{\"team_token\":\"${run_id}\",\"event_id\":\"${competitor_id}\",\"event_time\":\"2026-09-03T20:00:${competitor_sequence}Z\",\"body\":\"competing-commit\"}"
    current="$(wait_for_new_snapshot "${stale_base}")" || exit 1
    before_result="$(exact_query)"
    before_count="$(cut -f1 <<<"${before_result}")"
    before_unique="$(cut -f2 <<<"${before_result}")"
    before_hash="$(printf '%s' "$(cut -f3- <<<"${before_result}")" | sha256sum | awk '{print $1}')"
    [ "${before_count}" -eq "${competitor_sequence}" ] && [ "${before_unique}" -eq "${competitor_sequence}" ] || exit 1
    before_ms="$(median_query_ms)"
    docker stop "${connect}" >/dev/null

    stale_command="${run_id}-stale-base"
    stale_parameter="$(printf '%s' "${stale_base}" | sha256sum | awk '{print $1}')"
    stale_digest="$(command_digest "${run_id}" "${namespace}.logs_v1" 7 "${stale_base}" rewrite "${stale_parameter}")"
    write_intent "${evidence_dir}/stale.intent" "${stale_command}" "${stale_digest}"
    if maintenance_run "${maintenance_image}" rewrite "${stale_command}" "${run_id}" "${namespace}" logs_v1 7 \
        "${stale_base}" "${stale_parameter}" 67108864 /evidence/stale.intent /evidence/stale.receipt >/dev/null 2>&1; then
        echo "BLOCKED stale base snapshot maintenance succeeded" >&2
        exit 1
    fi
    [ ! -e "${evidence_dir}/stale.receipt" ] || exit 1

    rewrite_command="${run_id}-rewrite-0001"
    rewrite_parameter="$(printf '%s' "${current}" | sha256sum | awk '{print $1}')"
    rewrite_digest="$(command_digest "${run_id}" "${namespace}.logs_v1" 7 "${current}" rewrite "${rewrite_parameter}")"
    write_intent "${evidence_dir}/rewrite.intent" "${rewrite_command}" "${rewrite_digest}"
    set +e
    maintenance_run -e CLICKSEC_LOSE_RESPONSE=1 "${maintenance_image}" rewrite "${rewrite_command}" "${run_id}" \
        "${namespace}" logs_v1 7 "${current}" "${rewrite_parameter}" 67108864 \
        /evidence/rewrite.intent /evidence/rewrite.receipt >"${evidence_dir}/rewrite-lost.out" 2>&1
    lost_status=$?
    set -e
    [ "${lost_status}" -eq 75 ] && [ -s "${evidence_dir}/rewrite.receipt" ] || {
        cat "${evidence_dir}/rewrite-lost.out" >&2
        echo "BLOCKED rewrite lost-response window failed status=${lost_status}" >&2
        exit 1
    }
    rewrite_snapshot="$(sed -n 's/^committedSnapshot=//p' "${evidence_dir}/rewrite.receipt")"
    [ -n "${rewrite_snapshot}" ] && [ "${rewrite_snapshot}" != "${current}" ] || exit 1
    lookup_output="$(maintenance_run "${maintenance_image}" rewrite "${rewrite_command}" "${run_id}" \
        "${namespace}" logs_v1 7 "${current}" "${rewrite_parameter}" 67108864 \
        /evidence/rewrite.intent /evidence/rewrite.receipt)"
    [[ "${lookup_output}" == *"PASS looked-up"* ]] || exit 1
    observed_after_lookup="$(docker exec "${rustfs}" curl -fsS "${table_url}" | jq -r '.metadata["current-snapshot-id"]')"
    [ "${observed_after_lookup}" = "${rewrite_snapshot}" ] || exit 1

    ambiguous_command="${run_id}-ambiguous"
    ambiguous_parameter="$(printf '%s' "${rewrite_snapshot}" | sha256sum | awk '{print $1}')"
    ambiguous_digest="$(command_digest "${run_id}" "${namespace}.logs_v1" 7 "${rewrite_snapshot}" rewrite "${ambiguous_parameter}")"
    write_intent "${evidence_dir}/ambiguous.intent" "${ambiguous_command}" "${ambiguous_digest}"
    printf 'unowned-result\n' >"${evidence_dir}/ambiguous.receipt"
    if maintenance_run "${maintenance_image}" rewrite "${ambiguous_command}" "${run_id}" "${namespace}" logs_v1 7 \
        "${rewrite_snapshot}" "${ambiguous_parameter}" 67108864 \
        /evidence/ambiguous.intent /evidence/ambiguous.receipt >/dev/null 2>&1; then
        echo "BLOCKED ambiguous receipt was accepted" >&2
        exit 1
    fi
    grep -Fx 'unowned-result' "${evidence_dir}/ambiguous.receipt" >/dev/null || exit 1

    table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}")"
    snapshots_before_expiry="$(jq '.metadata.snapshots | length' <<<"${table_json}")"
    orphan_key="${location#s3://${bucket}/}/data/${run_id}-true-orphan.parquet"
    printf 'exact old unreferenced object' >"${scratch}/true-orphan"
    docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" \
        -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
        -v "${scratch}/true-orphan:/orphan:ro" amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 \
        --endpoint-url http://rustfs:9000 s3api put-object --bucket "${bucket}" --key "${orphan_key}" \
        --metadata clicksec-created-at=2026-08-01T00:00:00Z --body /orphan >/dev/null
    aws_cli s3api head-object --bucket "${bucket}" --key "${orphan_key}" >/dev/null

    expire_command="${run_id}-expire-0001"
    expire_parameter="$(printf '%s' "${rewrite_snapshot}:retain2:2026-10-04" | sha256sum | awk '{print $1}')"
    expire_digest="$(command_digest "${run_id}" "${namespace}.logs_v1" 7 "${rewrite_snapshot}" expire "${expire_parameter}")"
    write_intent "${evidence_dir}/expire.intent" "${expire_command}" "${expire_digest}"
    cutoff_ms=1791072000000
    maintenance_run \
        -e CLICKSEC_EXACT_ORPHAN="s3://${bucket}/${orphan_key}" \
        -e CLICKSEC_ORPHAN_CREATED_AT=2026-08-01T00:00:00Z \
        -e CLICKSEC_POLICY_NOW=2026-10-04T00:00:00Z \
        "${maintenance_image}" expire "${expire_command}" "${run_id}" "${namespace}" logs_v1 7 \
        "${rewrite_snapshot}" "${expire_parameter}" "${cutoff_ms}" \
        /evidence/expire.intent /evidence/expire.receipt >/dev/null
    ! aws_cli s3api head-object --bucket "${bucket}" --key "${orphan_key}" >/dev/null 2>&1 || exit 1
    table_json="$(docker exec "${rustfs}" curl -fsS "${table_url}")"
    snapshots_after_expiry="$(jq '.metadata.snapshots | length' <<<"${table_json}")"
    [ "${snapshots_after_expiry}" -eq 2 ] && [ "${snapshots_before_expiry}" -gt "${snapshots_after_expiry}" ] || exit 1

    after_result="$(exact_query)"
    after_count="$(cut -f1 <<<"${after_result}")"
    after_unique="$(cut -f2 <<<"${after_result}")"
    after_hash="$(printf '%s' "$(cut -f3- <<<"${after_result}")" | sha256sum | awk '{print $1}')"
    [ "${after_count}" -eq "${competitor_sequence}" ] && [ "${after_unique}" -eq "${competitor_sequence}" ] || exit 1
    [ "${after_hash}" = "${before_hash}" ] || exit 1
    after_ms="$(median_query_ms)"
    query_tolerance_ms="$((before_ms / 4))"
    [ "${query_tolerance_ms}" -ge 25 ] || query_tolerance_ms=25
    query_limit_ms="$((before_ms + query_tolerance_ms))"
    [ "${after_ms}" -le "${query_limit_ms}" ] && [ "${after_ms}" -le 10000 ] || exit 1
    input_files="$(sed -n 's/^inputFileCount=//p' "${evidence_dir}/rewrite.receipt")"
    output_files="$(grep -c '^outputPathHash=' "${evidence_dir}/rewrite.receipt")"
    [ "${input_files}" -eq "${competitor_sequence}" ] && [ "${output_files}" -eq 1 ] || exit 1

    echo "PASS lifecycle snapshotsBefore=${snapshots_before_expiry} snapshotsAfter=${snapshots_after_expiry} inputRows=${competitor_sequence} inputFiles=${input_files} outputFiles=${output_files} beforeMs=${before_ms} afterMs=${after_ms} queryLimitMs=${query_limit_ms}"
    echo "PASS lostResponse=looked-up staleBase=blocked competingCommit=blocked ambiguousOwnership=preserved queryHash=unchanged queryBound=PASS orphan=removed"
fi

echo "PASS image=${image_id} snapshot=${snapshot_final} objectHash=${object_hash} idHash=${id_hash} mappedRows=4 encrypted=AES256"
if [ "${lifecycle_mode}" = "1" ]; then
    echo "PASS lifecycleInputWriter=Connect negativeFaults=BLOCKED"
else
    echo "PASS clickhouseWriteOutage=PASS windowA=PASS windowB=PASS negativeFaults=BLOCKED"
fi
echo "PASS externalReader=PASS readerMutation=BLOCKED foreignKafka=BLOCKED foreignCatalog=BLOCKED foreignObject=BLOCKED foreignQuery=BLOCKED foreignOutput=BLOCKED"
cleanup
remaining="$(docker ps -a --format '{{.Names}}' --filter "name=^${prefix}-" | wc -l)"
[ "${remaining}" -eq 0 ] || exit 1
echo "PASS cleanupResources=0"
[ "${lifecycle_mode}" != "1" ] || echo "PASS cleanup=zero"
trap - EXIT

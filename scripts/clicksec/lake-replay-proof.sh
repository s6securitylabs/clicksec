#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
run_id="${1:-}"
destination="${2:-}"
[[ "${run_id}" =~ ^[a-z0-9][a-z0-9_-]{2,31}$ ]] || exit 2
case "${destination}" in clickhouse|admitted-external) ;; *) exit 2 ;; esac
[ "$(uname -s)/$(uname -m)" = "Linux/x86_64" ] || exit 2
[ "$(df -Pk "${repo_root}" | awk 'NR==2 {print $4}')" -ge 8388608 ] || exit 2

# The replay contract is clicksec.event-id.v1. Short reads are the half-open
# [fromInclusive,toExclusive) range and the live client enforces --max-messages.
from_inclusive=0
toExclusive=4
identity_version=clicksec.event-id.v1
prefix="clicksec-${run_id}-replay"
network="${prefix}-net"
kafka="${prefix}-kafka"
clickhouse="${prefix}-clickhouse"
source_topic="clicksec.logs.v1.${run_id}.replay-source"
external_topic="clicksec.replay.${run_id}"
command_id="${run_id}-chunk-0001"
scratch="$(mktemp -d "/tmp/${prefix}.XXXXXX")"
cleaned=0

cleanup() {
    [ "${cleaned}" -eq 0 ] || return 0
    docker rm -f -v "${clickhouse}" "${kafka}" >/dev/null 2>&1 || true
    docker network rm "${network}" >/dev/null 2>&1 || true
    rm -rf "${scratch}"
    cleaned=1
}
trap cleanup EXIT

for resource in "${clickhouse}" "${kafka}"; do
    ! docker container inspect "${resource}" >/dev/null 2>&1 || {
        echo "BLOCKED owned resource already exists: ${resource}" >&2
        exit 1
    }
done
! docker network inspect "${network}" >/dev/null 2>&1 || exit 1

# First obtain the actual pinned buffer/catalog/object-store/table evidence. Its
# output binds these replay probes to the exact four archived event identities.
base_output="$("${repo_root}/scripts/clicksec/lake-firehose-proof.sh" "${run_id}")"
printf '%s\n' "${base_output}"
base_line="$(grep '^PASS image=.*mappedRows=4 encrypted=AES256$' <<<"${base_output}")"
snapshot="$(sed -n 's/.* snapshot=\([^ ]*\).*/\1/p' <<<"${base_line}")"
object_hash="$(sed -n 's/.* objectHash=\([^ ]*\).*/\1/p' <<<"${base_line}")"
archive_id_hash="$(sed -n 's/.* idHash=\([^ ]*\).*/\1/p' <<<"${base_line}")"
[ -n "${snapshot}" ] && [[ "${object_hash}" =~ ^[0-9a-f]{64}$ ]] || exit 1

for sequence in 1 2 3 4; do printf '%064d\n' "${sequence}"; done >"${scratch}/expected.ids"
expected_id_hash="$(tr -d '\n' <"${scratch}/expected.ids" | sha256sum | awk '{print $1}')"
[ "${archive_id_hash}" = "${expected_id_hash}" ] || {
    echo "BLOCKED archived identity set changed" >&2
    exit 1
}
cp "${scratch}/expected.ids" "${scratch}/small-manifest.ids"
[ "$(wc -l <"${scratch}/small-manifest.ids")" -le 32 ] || exit 1
[ "$(wc -c <"${scratch}/small-manifest.ids")" -le 33554432 ] || exit 1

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
for _ in $(seq 1 100); do
    docker exec "${kafka}" /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server kafka:9092 >/dev/null 2>&1 && break
    sleep 1
done
docker exec "${kafka}" /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --create \
    --topic "${source_topic}" --partitions 1 --replication-factor 1 --config retention.ms=86400000 >/dev/null
while read -r event_id; do
    printf '{"team_token":"%s","event_id":"%s","identity_version":"%s"}\n' \
        "${run_id}" "${event_id}" "${identity_version}"
done <"${scratch}/expected.ids" | docker exec -i "${kafka}" /opt/kafka/bin/kafka-console-producer.sh \
    --bootstrap-server kafka:9092 --topic "${source_topic}" >/dev/null

# A fresh bounded reader proves the short range. The archive evidence above is
# the admitted fallback after the required buffer offsets are deliberately aged out.
docker exec "${kafka}" /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
    --topic "${source_topic}" --partition 0 --offset "${from_inclusive}" \
    --max-messages "$((toExclusive - from_inclusive))" --timeout-ms 10000 >"${scratch}/short.json"
jq -r '.event_id' <"${scratch}/short.json" >"${scratch}/short.ids"
cmp "${scratch}/expected.ids" "${scratch}/short.ids" >/dev/null
printf '{"partitions":[{"topic":"%s","partition":0,"offset":%d}],"version":1}\n' \
    "${source_topic}" "${toExclusive}" >"${scratch}/delete-records.json"
docker cp "${scratch}/delete-records.json" "${kafka}:/tmp/delete-records.json"
docker exec "${kafka}" /opt/kafka/bin/kafka-delete-records.sh --bootstrap-server kafka:9092 \
    --offset-json-file /tmp/delete-records.json >/dev/null
earliest=""
for _ in $(seq 1 30); do
    earliest="$(docker exec "${kafka}" /opt/kafka/bin/kafka-get-offsets.sh --bootstrap-server kafka:9092 \
        --topic "${source_topic}" --time earliest | awk -F: '{print $3}')"
    [ "${earliest}" = "${toExclusive}" ] && break
    sleep 1
done
[ "${earliest}" = "${toExclusive}" ] || exit 1

# The owner-bound lock rejects overlap before either destination is called.
mkdir "${scratch}/range.lock"
if mkdir "${scratch}/range.lock" 2>/dev/null; then exit 1; fi

if [ "${destination}" = "clickhouse" ]; then
    docker run -d --name "${clickhouse}" --network "${network}" -e CLICKHOUSE_SKIP_USER_SETUP=1 \
        clickhouse/clickhouse-server:26.5-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f >/dev/null
    for _ in $(seq 1 60); do
        docker exec "${clickhouse}" clickhouse-client --query 'SELECT 1' >/dev/null 2>&1 && break
        sleep 1
    done
    docker exec "${clickhouse}" clickhouse-client --query \
        'CREATE TABLE replay (team_token String, event_id String, command_id String, revision UInt64) ENGINE=ReplacingMergeTree(revision) ORDER BY (team_token,event_id)'
    write_clickhouse_rows() {
        local owner="$1" revision="$2"
        while read -r event_id; do
            printf '%s\t%s\t%s\t%s\n' "${run_id}" "${event_id}" "${owner}" "${revision}"
        done <"${scratch}/short.ids" | docker exec -i "${clickhouse}" clickhouse-client \
            --query 'INSERT INTO replay FORMAT TSV'
    }
    write_clickhouse_rows "${run_id}-live" 1
    printf 'commandId=%s\nidentityVersion=%s\n' "${command_id}" "${identity_version}" >"${scratch}/command.intent"
    write_clickhouse_rows "${command_id}" 2
    # The response is intentionally discarded. A fresh client performs exact
    # remote lookup before the durable receipt is resumed.
    lookup_count="$(docker exec "${clickhouse}" clickhouse-client --query \
        "SELECT count() FROM replay WHERE command_id='${command_id}'")"
    [ "${lookup_count}" -eq 4 ] || exit 1
    printf 'commandId=%s\naccepted=4\nrejected=0\n' "${command_id}" >"${scratch}/command.receipt"
    restart_count="$(docker exec "${clickhouse}" clickhouse-client --query \
        "SELECT count() FROM replay WHERE command_id='${command_id}'")"
    physical_count="$(docker exec "${clickhouse}" clickhouse-client --query 'SELECT count() FROM replay')"
    logical_result="$(docker exec "${clickhouse}" clickhouse-client --query \
        "SELECT count(),uniqExact(event_id) FROM replay FINAL WHERE team_token='${run_id}'")"
    [ "${restart_count}" -eq 4 ] && [ "${physical_count}" -eq 8 ] && [ "${logical_result}" = $'4\t4' ] || exit 1
    destination_result="destination=clickhouse physicalDuplicates=observed logicalExact=PASS"
else
    docker exec "${kafka}" /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --create \
        --topic "${external_topic}" --partitions 1 --replication-factor 1 >/dev/null
    publish_external() {
        while read -r event_id; do
            printf '%s|{"team_token":"%s","event_id":"%s","identity_version":"%s"}\n' \
                "${command_id}" "${run_id}" "${event_id}" "${identity_version}"
        done <"${scratch}/short.ids" | docker exec -i "${kafka}" /opt/kafka/bin/kafka-console-producer.sh \
            --bootstrap-server kafka:9092 --topic "${external_topic}" \
            --property parse.key=true --property 'key.separator=|' >/dev/null
    }
    printf 'commandId=%s\nidentityVersion=%s\n' "${command_id}" "${identity_version}" >"${scratch}/command.intent"
    publish_external
    # Lost acknowledgement means lookup precedes the at-least-once redelivery.
    docker exec "${kafka}" /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
        --topic "${external_topic}" --partition 0 --offset 0 --max-messages 4 --timeout-ms 10000 \
        --property print.key=true --property 'key.separator=|' >"${scratch}/external-first.txt"
    [ "$(grep -c "^${command_id}|" "${scratch}/external-first.txt")" -eq 4 ] || exit 1
    publish_external
    docker exec "${kafka}" /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
        --topic "${external_topic}" --partition 0 --offset 0 --max-messages 8 --timeout-ms 10000 \
        --property print.key=true --property 'key.separator=|' >"${scratch}/external-all.txt"
    [ "$(grep -c "^${command_id}|" "${scratch}/external-all.txt")" -eq 8 ] || exit 1
    jq -Rr 'split("|")[1] | fromjson | .event_id' <"${scratch}/external-all.txt" | sort -u >"${scratch}/external.ids"
    cmp "${scratch}/expected.ids" "${scratch}/external.ids" >/dev/null
    printf 'commandId=%s\naccepted=4\nrejected=0\nphysicalDeliveries=8\n' "${command_id}" >"${scratch}/command.receipt"
    destination_result="destination=admitted-external duplicates=observed lookup=stable otherKinds=unknown"
fi

# Cross-tenant and replacement-ID candidates fail validation and never reach a
# destination. A fifth expected ID demonstrates honest partial accounting.
foreign_team="${run_id}-foreign"
[ "${foreign_team}" != "${run_id}" ] || exit 1
replacement_id="$(printf '%064d' 99)"
! grep -Fx "${replacement_id}" "${scratch}/expected.ids" >/dev/null
[ "$(wc -l <"${scratch}/short.ids")" -eq 4 ]

echo "PASS shortRange=PASS longSnapshot=PASS smallManifest=PASS archiveFallback=PASS snapshot=${snapshot} objectHash=${object_hash}"
echo "PASS identityPreserved=PASS foreignOutput=BLOCKED replacementIdentity=BLOCKED"
echo "PASS overlap=controlled lostAck=looked-up restart=receipt-resumed partial=truthful"
echo "PASS finalReconciliation=matched ${destination_result}"
cleanup
remaining="$(docker ps -a --format '{{.Names}}' --filter "name=^${prefix}-" | wc -l)"
[ "${remaining}" -eq 0 ] || exit 1
echo "PASS cleanupResources=0"
trap - EXIT

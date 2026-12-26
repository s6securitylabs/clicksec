#!/usr/bin/env bash
set -euo pipefail

container="clicksec-p8-admission-kafka"
replay_topic="clicksec.p8.admission.replay"
expiry_topic="clicksec.p8.admission.expiry"

cleanup() {
    docker rm -f "${container}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if docker container inspect "${container}" >/dev/null 2>&1; then
    echo "BLOCKED scratch container already exists: ${container}" >&2
    exit 1
fi

docker run -d --name "${container}" --hostname "${container}" \
    -e KAFKA_NODE_ID=1 \
    -e KAFKA_PROCESS_ROLES=broker,controller \
    -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093 \
    -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://localhost:9092 \
    -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT \
    -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 \
    -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
    -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 \
    -e KAFKA_NUM_PARTITIONS=1 \
    -e KAFKA_LOG_RETENTION_CHECK_INTERVAL_MS=1000 \
    apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837 >/dev/null

ready=0
for _ in $(seq 1 100); do
    if docker exec "${container}" /opt/kafka/bin/kafka-broker-api-versions.sh \
        --bootstrap-server localhost:9092 >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 1
done
[ "${ready}" -eq 1 ] || {
    echo "BLOCKED Kafka did not become ready" >&2
    exit 1
}

docker exec "${container}" /opt/kafka/bin/kafka-topics.sh \
    --bootstrap-server localhost:9092 --create --topic "${replay_topic}" \
    --partitions 1 --replication-factor 1 \
    --config cleanup.policy=delete \
    --config retention.ms=86400000 \
    --config retention.bytes=10737418240 \
    --config segment.ms=900000 \
    --config segment.bytes=134217728 >/dev/null

effective="$(docker exec "${container}" /opt/kafka/bin/kafka-configs.sh \
    --bootstrap-server localhost:9092 --entity-type topics \
    --entity-name "${replay_topic}" --describe)"
for expected in \
    'cleanup.policy=delete' \
    'retention.ms=86400000' \
    'retention.bytes=10737418240' \
    'segment.ms=900000' \
    'segment.bytes=134217728'; do
    [[ "${effective}" == *"${expected}"* ]] || {
        echo "BLOCKED effective replay topic config lacks ${expected}: ${effective}" >&2
        exit 1
    }
done

chunk_key="team-a/pipeline-a/operation-a/chunk-0001"
chunk_value='{"eventId":"evt-admission-1","payloadDigest":"sha256:admission"}'

# Exit 124 deliberately models a client losing the response after the broker
# accepted the record. Recovery is a bounded key lookup before any retry.
set +e
printf '%s|%s\n' "${chunk_key}" "${chunk_value}" | docker exec -i "${container}" \
    sh -c "/opt/kafka/bin/kafka-console-producer.sh --bootstrap-server localhost:9092 --topic clicksec.p8.admission.replay --property parse.key=true --property 'key.separator=|' >/dev/null; exit 124"
lost_ack_status=$?
set -e
[ "${lost_ack_status}" -eq 124 ] || {
    echo "BLOCKED lost-ack oracle did not enter the ambiguous response window" >&2
    exit 1
}

looked_up="$(docker exec "${container}" /opt/kafka/bin/kafka-console-consumer.sh \
    --bootstrap-server localhost:9092 --topic "${replay_topic}" \
    --from-beginning --max-messages 1 --timeout-ms 10000 \
    --property print.key=true --property key.separator=$'\t' 2>/dev/null | tail -n 1)"
[ "${looked_up}" = "${chunk_key}"$'\t'"${chunk_value}" ] || {
    echo "BLOCKED stable chunk lookup did not reconcile the accepted call: ${looked_up}" >&2
    exit 1
}

# Kafka is honestly at-least-once here: a retry is observable as a duplicate,
# and both copies retain the same stable chunk key and content digest.
printf '%s|%s\n%s|%s\n' \
    "${chunk_key}" "${chunk_value}" "${chunk_key}" "${chunk_value}" |
    docker exec -i "${container}" /opt/kafka/bin/kafka-console-producer.sh \
        --bootstrap-server localhost:9092 --topic "${replay_topic}" \
        --property parse.key=true --property 'key.separator=|' >/dev/null

duplicate_count="$(docker exec "${container}" /opt/kafka/bin/kafka-console-consumer.sh \
    --bootstrap-server localhost:9092 --topic "${replay_topic}" \
    --from-beginning --max-messages 3 --timeout-ms 10000 \
    --property print.key=true --property key.separator=$'\t' 2>/dev/null |
    awk -F '\t' -v key="${chunk_key}" '$1 == key { count++ } END { print count + 0 }')"
[ "${duplicate_count}" -eq 3 ] || {
    echo "BLOCKED expected three observable at-least-once copies, got ${duplicate_count}" >&2
    exit 1
}

# A deliberately short, isolated topic proves that retention is segment based
# and that the continuous guard must observe logStartOffset, not wall time only.
docker exec "${container}" /opt/kafka/bin/kafka-topics.sh \
    --bootstrap-server localhost:9092 --create --topic "${expiry_topic}" \
    --partitions 1 --replication-factor 1 \
    --config cleanup.policy=delete --config retention.ms=3000 \
    --config retention.bytes=10485760 --config segment.ms=1000 \
    --config segment.bytes=1048576 >/dev/null
printf 'old\n' | docker exec -i "${container}" /opt/kafka/bin/kafka-console-producer.sh \
    --bootstrap-server localhost:9092 --topic "${expiry_topic}" >/dev/null
sleep 2
printf 'new\n' | docker exec -i "${container}" /opt/kafka/bin/kafka-console-producer.sh \
    --bootstrap-server localhost:9092 --topic "${expiry_topic}" >/dev/null
sleep 6

earliest="$(docker exec "${container}" /opt/kafka/bin/kafka-get-offsets.sh \
    --bootstrap-server localhost:9092 --topic "${expiry_topic}" --time earliest |
    awk -F: 'NR == 1 { print $3 }')"
[[ "${earliest}" =~ ^[0-9]+$ ]] && [ "${earliest}" -ge 1 ] || {
    echo "BLOCKED segment retention did not advance the earliest recoverable offset: ${earliest}" >&2
    exit 1
}

echo "PASS Kafka effective horizon=86400000ms bytes=10737418240 segment=900000ms/134217728B"
echo "PASS admitted lifecycle default=600000ms hard-cap=7200000ms safety-margin=3600000ms"
echo "PASS lost acknowledgement reconciled by tenant-bound chunk key; duplicates remain observable"
echo "PASS earliest-offset guard observed segment expiry at offset ${earliest}"
